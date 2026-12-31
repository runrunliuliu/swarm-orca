"""peer_swarm.merge_train & git_cache: D-level offline tests over real local bare git repos.

Covers issue #663 (Wave C2) acceptance criteria and safety invariants:
1. 64 concurrent candidate branches (disjoint healthy, conflicting, scope-violating,
   hidden regression bad branches): batch throughput amplification, pre-screen rejection,
   O(log K) parallel bisection, and zero `main` pollution.
2. Verifier mid-run timeout (process-group SIGKILL) and crash/outage reassignment to a
   healthy verifier, plus retryable infrastructure exhaustion (no terminal `merge_fail`).
3. Crash between `git push main` and `integrator.jsonl` write: restart reconciles via
   `Peer-Source-Sha` trailer idempotently without duplicate merges.
4. `integration.mode == "external"` never starts local `integrator.py`; `"local"` has
   zero regression.
5. Trusted Board-identity scope policy (narrowing only, protected delete/rename with
   NUL-safe no-rename diff, exact tip SHA), file-backed `bearerFile` transport isolation,
   interaction-regression sibling rebuild, speculative pipeline promotion & clean discard,
   local read-only `GitMirrorCache`, and standalone CLI `main(--once)`.
"""

import json
import os
import subprocess
import tempfile
import threading
import types
import unittest
from pathlib import Path
from unittest import mock

from peer_swarm import git_cache, merge_train, plan as plan_module, scheduler as scheduler_module
from peer_swarm.errors import Refusal
from peer_swarm.integrator import Integrator, install_pre_receive_hook
from peer_swarm.merge_train import LocalVerifier, MergeTrain, VerifierPool

from core.test_peer_integrator import FakeBoard


def _git(repo, *args, check=True):
    result = subprocess.run(
        ["git", "-C", str(repo), *args],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    if check and result.returncode != 0:
        raise AssertionError(
            "git %s failed: %s" % (args[0], result.stderr.decode("utf-8", "replace"))
        )
    return result


def _sha(repo, rev="HEAD"):
    return _git(repo, "rev-parse", rev).stdout.decode().strip()


def _patch_body(branch, sha, evidence="pytest tests/ -q green", scope=None):
    lines = [
        "branch=" + branch,
        "head_sha=" + sha,
        "evidence=" + evidence,
    ]
    if scope:
        lines.append("scope=" + scope)
    return "\n".join(lines) + "\n\nnotes\n"


VERIFY_CHECK_BAD = [
    "python3", "-c",
    "import pathlib, sys; "
    "bad = any(p.name.startswith('REGRESSION_BAD') for p in pathlib.Path('.').rglob('*')); "
    "sys.exit(1 if bad else 0)",
]


def _make_plan(repo, verify_argv, *, batch_size=12, max_speculative=0,
               verifier_concurrency=4, timeout_ms=30000, max_depth=128,
               mode="local"):
    return {
        "integration": {
            "enabled": True,
            "mode": mode,
            "remoteUrl": str(repo),
            "mainBranch": "main",
            "branchPrefix": "peer/",
            "verifyCommand": verify_argv,
            "verifyTimeoutMs": timeout_ms,
            "verifyLimits": {"cpuSeconds": 60, "memoryBytes": 1_073_741_824},
            "mergeStrategy": "rebase_ff_only",
            "maxQueueDepth": max_depth,
            "mergeTrain": {
                "batchSize": batch_size,
                "maxSpeculativeBatches": max_speculative,
                "verifierConcurrency": verifier_concurrency,
            },
        }
    }


class MergeTrainCase(unittest.TestCase):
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
        (self.work / "shared.txt").write_text("line1\nline2\nline3\n", encoding="utf-8")
        (self.work / "protected").mkdir()
        (self.work / "protected" / "policy.cfg").write_text("strict=true\n", encoding="utf-8")
        (self.work / "protected" / "keep.cfg").write_text("keep=true\n", encoding="utf-8")
        _git(self.work, "add", "-A")
        _git(self.work, "commit", "-qm", "base")
        _git(self.work, "remote", "add", "origin", str(self.bare))
        _git(self.work, "push", "-q", "origin", "main")
        _git(self.bare, "symbolic-ref", "HEAD", "refs/heads/main")
        install_pre_receive_hook(self.bare, main_branch="main")
        self.state = self.root / "state"
        self.board = FakeBoard()

    def make_branch(self, name, files=None, *, delete=(), rename=(), base="origin/main",
                    message=None):
        _git(self.work, "fetch", "-q", "origin")
        _git(self.work, "checkout", "-q", "-B", name, base)
        for rel, text in (files or {}).items():
            target = self.work / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
        for rel in delete:
            target = self.work / rel
            if target.exists():
                target.unlink()
        for src, dst in rename:
            src_path = self.work / src
            dst_path = self.work / dst
            dst_path.parent.mkdir(parents=True, exist_ok=True)
            src_path.rename(dst_path)
        _git(self.work, "add", "-A")
        _git(self.work, "commit", "-qm", message or ("work on " + name))
        sha = _sha(self.work)
        _git(self.work, "push", "-q", "origin", name)
        _git(self.work, "checkout", "-q", "--detach", "origin/main")
        return sha

    def journal(self):
        path = self.state / "integrator.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()
                if line.strip()]

    def main_show(self, path):
        return _git(self.bare, "show", "main:" + path, check=False)

    def test_verifier_pool_snapshot_reports_slot_state(self):
        v1 = types.SimpleNamespace(verifier_id="v1", healthy=True, in_use=True)
        v2 = types.SimpleNamespace(verifier_id="v2", healthy=False, in_use=False)
        pool = VerifierPool([v1, v2])
        self.addCleanup(pool.close)
        self.assertEqual(pool.snapshot(), [
            {"verifierId": "v1", "healthy": True, "inUse": True},
            {"verifierId": "v2", "healthy": False, "inUse": False},
        ])

    def test_status_document_includes_batches_and_pool(self):
        # Issue #717 (AD9): the status doc carries batch composition and the
        # verifier-pool slots so the Center can render them read-only.
        plan = _make_plan(self.bare, VERIFY_CHECK_BAD, verifier_concurrency=2)
        train = MergeTrain(self.state, plan, self.board, "run_1")
        self.addCleanup(train.close)

        class _Pool:
            def snapshot(self):
                return [{"verifierId": "v1", "healthy": True, "inUse": True}]

            def close(self):
                pass

        train._pool = _Pool()
        train._last_batches = [{
            "batchIndex": 0, "speculative": False,
            "baseSha": "a" * 40, "tipSha": "b" * 40,
            "candidates": [{"postId": "p1"}], "conflictFiles": [],
        }]
        train._phase = "verifying"
        train._in_flight = [{"batchIndex": 1, "candidates": [{"prIndex": 77}]}]
        train._write_status({"reconciled": 0, "enqueued": 0, "merged": 0,
                             "conflicts": 0, "failed": 0, "rejected": 0,
                             "speculativePromoted": 0,
                             "speculativeDiscarded": 0, "gaps": []})
        status = json.loads((self.state / "integration-status.json").read_text())
        self.assertEqual(status["verifierPool"],
                         [{"verifierId": "v1", "healthy": True, "inUse": True}])
        self.assertEqual(status["batches"][0]["baseSha"], "a" * 40)
        self.assertEqual(status["batches"][0]["candidates"], [{"postId": "p1"}])
        self.assertEqual(status["phase"], "verifying")
        self.assertEqual(status["inFlightBatches"][0]["candidates"], [{"prIndex": 77}])


    # -----------------------------------------------------------------------
    # D1: 64 concurrent candidate branches (disjoint + conflicts + scope + bad)

    def test_64_concurrent_branches_batching_prescreen_and_bisection(self):
        # Advance main once after creating a base ref so conflicting branches truly conflict.
        base_before = _sha(self.bare, "refs/heads/main")
        # Push a commit on main touching shared.txt so branches based on `base_before`
        # editing shared.txt deterministically conflict on rebase.
        _git(self.work, "checkout", "-q", "-B", "main", "origin/main")
        (self.work / "shared.txt").write_text("main-line1\nmain-line2\nmain-line3\n",
                                              encoding="utf-8")
        _git(self.work, "add", "shared.txt")
        _git(self.work, "commit", "-qm", "advance main shared.txt")
        _git(self.work, "push", "-q", "origin", "main")
        _git(self.work, "checkout", "-q", "--detach", "origin/main")

        allowed_scopes = {
            "disp_worker_ok": ["src/"],
            "disp_worker_limited": ["src/limited/"],
        }
        protected_paths = ["protected/"]

        clean_branches = []
        # 54 clean disjoint branches
        for idx in range(54):
            bname = "peer/clean-%02d" % idx
            rel = "src/mod_%02d.txt" % idx
            sha = self.make_branch(bname, {rel: "ok-%02d\n" % idx})
            self.board.add(_patch_body(bname, sha), author="disp_worker_ok")
            clean_branches.append((bname, rel))

        # 4 conflicting branches (editing shared.txt from older base_before, allowed scope)
        allowed_scopes["disp_worker_conflict"] = ["shared.txt"]
        for idx in range(4):
            bname = "peer/conflict-%d" % idx
            sha = self.make_branch(
                bname, {"shared.txt": "conflict-%d\nline2\nline3\n" % idx},
                base=base_before,
            )
            self.board.add(_patch_body(bname, sha), author="disp_worker_conflict")

        # 4 scope-violating branches:
        #   (a) edit protected path
        sha_s0 = self.make_branch("peer/scope-0", {"protected/policy.cfg": "strict=false\n"})
        self.board.add(_patch_body("peer/scope-0", sha_s0), author="disp_worker_ok")
        #   (b) delete protected path
        sha_s1 = self.make_branch("peer/scope-1", delete=["protected/keep.cfg"])
        self.board.add(_patch_body("peer/scope-1", sha_s1), author="disp_worker_ok")
        #   (c) rename protected path out of protected/
        sha_s2 = self.make_branch("peer/scope-2",
                                  rename=[("protected/policy.cfg", "src/stolen.cfg")])
        self.board.add(_patch_body("peer/scope-2", sha_s2), author="disp_worker_ok")
        #   (d) edit outside trusted author's allowed_scopes
        sha_s3 = self.make_branch("peer/scope-3", {"src/other/escape.txt": "escape\n"})
        self.board.add(_patch_body("peer/scope-3", sha_s3), author="disp_worker_limited")

        # 2 hidden-regression bad branches
        bad_shas = set()
        for idx in range(2):
            bname = "peer/bad-%d" % idx
            sha = self.make_branch(bname, {"src/REGRESSION_BAD_%d.txt" % idx: "boom\n"})
            self.board.add(_patch_body(bname, sha), author="disp_worker_ok")
            bad_shas.add(sha)

        self.assertEqual(len(self.board.posts), 64)

        plan = _make_plan(self.bare, VERIFY_CHECK_BAD, batch_size=16,
                          verifier_concurrency=4, max_depth=128)
        train = MergeTrain(
            self.state, plan, self.board, "run_1",
            allowed_scopes=allowed_scopes,
            protected_paths=protected_paths,
        )
        self.addCleanup(train.close)
        outcomes = train.tick()

        self.assertEqual(outcomes["enqueued"], 64)
        self.assertEqual(outcomes["merged"], 54)
        self.assertEqual(outcomes["conflicts"], 4)
        self.assertEqual(outcomes["rejected"], 4)
        self.assertEqual(outcomes["failed"], 2)
        self.assertEqual(outcomes["gaps"], [])

        # Throughput amplification: 54 clean + 2 bad branches verified in far fewer calls than 56.
        self.assertLess(train._verify_calls, 25)

        records = self.journal()
        failed_shas = {r["sourceSha"] for r in records if r["type"] == "merge_fail"}
        self.assertEqual(failed_shas, bad_shas)
        scope_rejs = [r for r in records if r["type"] == "rejected_scope_violation"]
        self.assertEqual(len(scope_rejs), 4)

        # Verify main has all 54 clean files, zero bad files, and intact protected files.
        for _, rel in clean_branches:
            self.assertEqual(self.main_show(rel).returncode, 0)
        for idx in range(2):
            self.assertNotEqual(self.main_show("src/REGRESSION_BAD_%d.txt" % idx).returncode, 0)
        self.assertEqual(self.main_show("protected/policy.cfg").stdout.decode(), "strict=true\n")
        self.assertEqual(self.main_show("protected/keep.cfg").stdout.decode(), "keep=true\n")

    # -----------------------------------------------------------------------
    # D2: Verifier timeout (process-group SIGKILL + reassign + exhaustion), crash failover

    def test_verifier_timeout_kills_pgid_and_reassigns_to_healthy_verifier(self):
        child_pid_file = self.root / "child_reassign.pid"
        verify_hang = [
            "python3", "-c",
            "import pathlib, subprocess, sys, time; "
            "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
            "pathlib.Path(%r).write_text(str(p.pid)); "
            "time.sleep(60)" % str(child_pid_file),
        ]
        sha = self.make_branch("peer/hang-reassign", {"src/hang_ok.txt": "ok\n"})
        self.board.add(_patch_body("peer/hang-reassign", sha))

        limits = {"cpuSeconds": 60, "memoryBytes": 1_073_741_824}
        hanging = LocalVerifier(
            "verifier-hanging",
            self.root / "v-hanging",
            verify_command=verify_hang,
            verify_timeout_ms=400,
            verify_limits=limits,
        )
        healthy = LocalVerifier(
            "verifier-healthy",
            self.root / "v-healthy",
            verify_command=VERIFY_CHECK_BAD,
            verify_timeout_ms=30000,
            verify_limits=limits,
        )
        pool = VerifierPool([hanging, healthy])
        self.addCleanup(pool.close)

        plan = _make_plan(self.bare, VERIFY_CHECK_BAD, batch_size=4, verifier_concurrency=2)
        train = MergeTrain(self.state, plan, self.board, "run_1", verifier_pool=pool)
        outcomes = train.tick()

        # Hung verifier timed out, killed its child process group, was retired, and the
        # exact same commit tip succeeded on the healthy verifier.
        self.assertEqual(outcomes["merged"], 1)
        self.assertEqual(outcomes["failed"], 0)
        self.assertEqual(pool.healthy_count(), 1)
        self.assertFalse(hanging.healthy)
        self.assertEqual(self.main_show("src/hang_ok.txt").stdout.decode(), "ok\n")

        self.assertTrue(child_pid_file.is_file())
        child_pid = int(child_pid_file.read_text().strip())
        with self.assertRaises(ProcessLookupError):
            os.kill(child_pid, 0)

    def test_verifier_timeout_exhaustion_leaves_pending_and_recovers_next_tick(self):
        child_pid_file = self.root / "child_exhaust.pid"
        hang_flag = self.root / "transient_hang.flag"
        hang_flag.write_text("1", encoding="utf-8")
        # Single unchanged verifyCommand: hangs while `hang_flag` exists, passes once cleared.
        verify_transient = [
            "python3", "-c",
            "import pathlib, subprocess, sys, time\n"
            "flag = pathlib.Path(%r)\n"
            "if flag.exists():\n"
            "    p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
            "    pathlib.Path(%r).write_text(str(p.pid))\n"
            "    time.sleep(60)\n"
            "sys.exit(0)\n" % (str(hang_flag), str(child_pid_file)),
        ]
        main_before = _sha(self.bare, "refs/heads/main")
        sha = self.make_branch("peer/hang-exhaust", {"src/recover.txt": "recovered\n"})
        self.board.add(_patch_body("peer/hang-exhaust", sha))

        plan = _make_plan(self.bare, verify_transient, batch_size=4,
                          verifier_concurrency=1, timeout_ms=400)
        train = MergeTrain(self.state, plan, self.board, "run_1")
        self.addCleanup(train.close)

        # Tick 1: transient outage exhausts the owned verifier pool -> pending retained,
        # main untouched, no terminal merge_fail, child process group SIGKILLed.
        out1 = train.tick()
        self.assertEqual(out1["merged"], 0)
        self.assertEqual(out1["failed"], 0)
        self.assertEqual(_sha(self.bare, "refs/heads/main"), main_before)
        self.assertTrue(any(g["code"] == "verifier_infra_exhausted" for g in out1["gaps"]))
        self.assertFalse(any(r["type"] == "merge_fail" for r in self.journal()))
        self.assertEqual(train._pool.healthy_count(), 0)
        child_pid = int(child_pid_file.read_text().strip())
        with self.assertRaises(ProcessLookupError):
            os.kill(child_pid, 0)

        # Clear transient outage and call tick() on the SAME MergeTrain instance with
        # the UNCHANGED command: owned pool is replenished and pending branch merges.
        hang_flag.unlink()
        out2 = train.tick()
        self.assertEqual(out2["merged"], 1)
        self.assertEqual(out2["failed"], 0)
        self.assertEqual(out2["gaps"], [])
        self.assertEqual(train._pool.healthy_count(), 1)
        self.assertEqual(self.main_show("src/recover.txt").stdout.decode(), "recovered\n")

    def test_verifier_crash_reassigns_to_healthy_verifier(self):
        sha = self.make_branch("peer/good-failover", {"src/ok.txt": "ok\n"})
        self.board.add(_patch_body("peer/good-failover", sha))

        class CrashingVerifier:
            verifier_id = "verifier-dead"
            healthy = True

            def verify(self, source_repo, commit_sha):
                raise RuntimeError("verifier host died mid-run")

        plan = _make_plan(self.bare, VERIFY_CHECK_BAD, batch_size=4, verifier_concurrency=2)
        healthy = LocalVerifier(
            "verifier-healthy",
            self.root / "healthy-verifier",
            verify_command=VERIFY_CHECK_BAD,
            verify_timeout_ms=30000,
            verify_limits={"cpuSeconds": 60, "memoryBytes": 1_073_741_824},
        )
        pool = VerifierPool([CrashingVerifier(), healthy])
        self.addCleanup(pool.close)

        train = MergeTrain(self.state, plan, self.board, "run_1", verifier_pool=pool)
        outcomes = train.tick()

        self.assertEqual(outcomes["merged"], 1)
        self.assertEqual(outcomes["failed"], 0)
        self.assertEqual(pool.healthy_count(), 1)
        self.assertEqual(self.main_show("src/ok.txt").stdout.decode(), "ok\n")

    def test_verifier_infra_exhaustion_stays_retryable_without_merge_fail(self):
        sha = self.make_branch("peer/retryable", {"src/retry.txt": "retry\n"})
        self.board.add(_patch_body("peer/retryable", sha))

        class DeadVerifier:
            verifier_id = "verifier-down"
            healthy = True

            def verify(self, source_repo, commit_sha):
                return {"ok": False, "infraError": True, "detail": "connection reset"}

        plan = _make_plan(self.bare, VERIFY_CHECK_BAD, batch_size=4, verifier_concurrency=1)
        dead_pool = VerifierPool([DeadVerifier()])
        self.addCleanup(dead_pool.close)

        train1 = MergeTrain(self.state, plan, self.board, "run_1", verifier_pool=dead_pool)
        out1 = train1.tick()
        self.assertEqual(out1["merged"], 0)
        self.assertEqual(out1["failed"], 0)
        self.assertTrue(any(g["code"] == "verifier_infra_exhausted" for g in out1["gaps"]))
        # No terminal merge_fail was written: candidate stays pending for the next tick.
        self.assertFalse(any(r["type"] == "merge_fail" for r in self.journal()))
        # Caller-managed pool ownership is preserved: MergeTrain does NOT replace it.
        out1_again = train1.tick()
        self.assertIs(train1._pool, dead_pool)
        self.assertEqual(out1_again["merged"], 0)
        self.assertTrue(any(g["code"] == "verifier_infra_exhausted" for g in out1_again["gaps"]))

        # Next tick with a healthy verifier pool merges the still-pending candidate cleanly.
        train2 = MergeTrain(self.state, plan, self.board, "run_1")
        self.addCleanup(train2.close)
        out2 = train2.tick()
        self.assertEqual(out2["merged"], 1)
        self.assertEqual(self.main_show("src/retry.txt").stdout.decode(), "retry\n")

    # -----------------------------------------------------------------------
    # D3: Crash after git push main before integrator.jsonl write -> trailer reconcile

    def test_crash_after_push_before_journal_reconciles_idempotently(self):
        sha_a = self.make_branch("peer/crash-a", {"src/ca.txt": "a\n"})
        sha_b = self.make_branch("peer/crash-b", {"src/cb.txt": "b\n"})
        self.board.add(_patch_body("peer/crash-a", sha_a))
        self.board.add(_patch_body("peer/crash-b", sha_b))

        class SimulatedCrash(RuntimeError):
            pass

        def crash_after_push(_batch):
            raise SimulatedCrash("power lost after git push")

        plan = _make_plan(self.bare, VERIFY_CHECK_BAD, batch_size=8, verifier_concurrency=2)
        train1 = MergeTrain(
            self.state, plan, self.board, "run_1",
            hooks={"after_push": crash_after_push},
        )
        self.addCleanup(train1.close)
        with self.assertRaises(SimulatedCrash):
            train1.tick()

        # Both files are already on main, but integrator.jsonl has zero merge_ok records.
        main_after_crash = _sha(self.bare, "refs/heads/main")
        self.assertEqual(self.main_show("src/ca.txt").stdout.decode(), "a\n")
        self.assertEqual(self.main_show("src/cb.txt").stdout.decode(), "b\n")
        self.assertFalse(any(r["type"] == "merge_ok" for r in self.journal()))

        # Restarted MergeTrain reconciles both commits via Peer-Source-Sha trailers without re-merging.
        train2 = MergeTrain(self.state, plan, self.board, "run_1")
        self.addCleanup(train2.close)
        out2 = train2.tick()
        self.assertEqual(out2["reconciled"], 2)
        self.assertEqual(out2["merged"], 0)
        self.assertEqual(_sha(self.bare, "refs/heads/main"), main_after_crash)

        merge_oks = [r for r in self.journal() if r["type"] == "merge_ok"]
        self.assertEqual(len(merge_oks), 2)
        self.assertTrue(all(r.get("reconciled") is True and r.get("via") == "trailer_scan"
                            for r in merge_oks))

    # -----------------------------------------------------------------------
    # D4: integration.mode == "external" never starts local integrator; "local" zero regression

    def test_external_mode_never_starts_local_integrator_and_local_mode_works(self):
        ext_sched = types.SimpleNamespace(
            plan={"integration": {"enabled": True, "mode": "external"}},
            _integrator_halt=threading.Event(),
            _integrator_thread=None,
            _integrator_run_ids={"run_1"},
        )
        ext_sched._integration_enabled = types.MethodType(
            scheduler_module.Scheduler._integration_enabled, ext_sched
        )
        self.assertFalse(ext_sched._integration_enabled())
        with mock.patch.object(scheduler_module.threading, "Thread",
                               side_effect=AssertionError("local integrator started")):
            scheduler_module.Scheduler._service_integrator(ext_sched, None)
        self.assertIsNone(ext_sched._integrator_thread)
        self.assertTrue(scheduler_module.Scheduler._drain_integration(ext_sched, None))

        # Single-machine local mode (`mode == "local"`) keeps full Integrator behavior.
        sha = self.make_branch("peer/local-ok", {"src/local.txt": "local\n"})
        self.board.add(_patch_body("peer/local-ok", sha))
        local_plan = _make_plan(self.bare, VERIFY_CHECK_BAD, mode="local")
        local_integrator = Integrator(self.state / "local", local_plan, self.board, "run_1")
        out = local_integrator.tick()
        self.assertEqual(out["merged"], 1)
        self.assertEqual(self.main_show("src/local.txt").stdout.decode(), "local\n")

    # -----------------------------------------------------------------------
    # Scope narrowing, authenticated identity, spaces in paths, tip mismatch

    def test_scope_policy_identity_binding_narrowing_and_tip_mismatch(self):
        # 1. Unknown author fails closed even when branch prefix matches.
        sha_unknown = self.make_branch("peer/unknown-author", {"src/a/u.txt": "u\n"})
        self.board.add(_patch_body("peer/unknown-author", sha_unknown), author="disp_stranger")

        # 2. Candidate self-declared scope cannot widen trusted policy.
        sha_widen = self.make_branch("peer/widen", {"src/b/w.txt": "w\n"})
        self.board.add(_patch_body("peer/widen", sha_widen, scope="src/"), author="disp_a")

        # 3. Candidate self-declared scope CAN narrow trusted policy.
        sha_narrow = self.make_branch("peer/narrow", {"src/a/other.txt": "n\n"})
        self.board.add(_patch_body("peer/narrow", sha_narrow, scope="src/a/sub/"), author="disp_a")

        # 4. Path with spaces under protected dir is caught by NUL-safe diff.
        sha_space = self.make_branch("peer/space", {"protected/has space.txt": "s\n"})
        self.board.add(_patch_body("peer/space", sha_space), author="disp_a")

        # 5. Branch tip moved after post -> head_sha_not_branch_tip before diff.
        sha_old = self.make_branch("peer/moved", {"src/a/m1.txt": "1\n"})
        self.make_branch("peer/moved", {"src/a/m2.txt": "2\n"}, base="origin/peer/moved")
        self.board.add(_patch_body("peer/moved", sha_old), author="disp_a")

        plan = _make_plan(self.bare, VERIFY_CHECK_BAD, batch_size=8, verifier_concurrency=2)
        train = MergeTrain(
            self.state, plan, self.board, "run_1",
            allowed_scopes={"disp_a": ["src/a/"]},
            protected_paths=["protected/"],
        )
        self.addCleanup(train.close)
        out = train.tick()

        self.assertEqual(out["merged"], 0)
        self.assertEqual(out["rejected"], 4)
        self.assertEqual(out["failed"], 1)
        reasons = {r.get("sourceBranch"): (r["type"], r.get("reason"))
                   for r in self.journal() if r["type"] != "patch_summary_enqueued"}
        self.assertEqual(reasons["peer/unknown-author"],
                         ("rejected_scope_violation", "author_not_in_scope_policy"))
        self.assertEqual(reasons["peer/widen"],
                         ("rejected_scope_violation", "outside_allowed_scope"))
        self.assertEqual(reasons["peer/narrow"],
                         ("rejected_scope_violation", "outside_declared_scope"))
        self.assertEqual(reasons["peer/space"],
                         ("rejected_scope_violation", "protected_path_touched"))
        self.assertEqual(reasons["peer/moved"],
                         ("merge_fail", "head_sha_not_branch_tip"))

    def test_scope_policy_preserves_raw_paths_rejects_empty_prefix_and_rechecks_rebase(self):
        # 1. Raw Git paths with leading whitespace or literal backslash never normalize into allowed.
        ok_ws, reason_ws, _ = merge_train.check_scope_policy(
            {" src/a.txt"}, author_id="disp_a", allowed_scopes={"disp_a": ["src/"]}
        )
        self.assertFalse(ok_ws)
        self.assertEqual(reason_ws, "outside_allowed_scope")

        ok_bs, reason_bs, _ = merge_train.check_scope_policy(
            {"src\\a.txt"}, author_id="disp_a", allowed_scopes={"disp_a": ["src/"]}
        )
        self.assertFalse(ok_bs)
        self.assertEqual(reason_bs, "outside_allowed_scope")

        # 2. Empty/dot allow prefixes fail closed instead of allowing everything.
        for bad_prefix in ("", ".", "./", "/", "src/../protected"):
            ok_empty, reason_empty, _ = merge_train.check_scope_policy(
                {"src/a.txt"}, author_id="disp_a", allowed_scopes={"disp_a": [bad_prefix]}
            )
            self.assertFalse(ok_empty, msg=bad_prefix)
            self.assertEqual(reason_empty, "invalid_scope_policy")

        # 3. Upstream rename on main redirects a candidate's edit into protected/:
        #    pre-screen sees `src/movable.txt` (allowed), but post-rebase effective diff
        #    touches `protected/movable.txt` and must be rejected without polluting main.
        _git(self.work, "checkout", "-q", "-B", "main", "origin/main")
        (self.work / "src").mkdir(exist_ok=True)
        (self.work / "src" / "movable.txt").write_text("line1\nline2\nline3\n", encoding="utf-8")
        _git(self.work, "add", "src/movable.txt")
        _git(self.work, "commit", "-qm", "add movable")
        _git(self.work, "push", "-q", "origin", "main")
        base_with_movable = _sha(self.work)

        # Candidate branches from `base_with_movable` and edits `src/movable.txt`.
        sha_cand = self.make_branch(
            "peer/edit-movable",
            {"src/movable.txt": "line1\nline2-edited\nline3\n"},
            base=base_with_movable,
        )

        # Meanwhile main renames `src/movable.txt` -> `protected/movable.txt`.
        _git(self.work, "checkout", "-q", "-B", "main", "origin/main")
        _git(self.work, "mv", "src/movable.txt", "protected/movable.txt")
        _git(self.work, "commit", "-qm", "move into protected")
        _git(self.work, "push", "-q", "origin", "main")
        _git(self.work, "checkout", "-q", "--detach", "origin/main")
        main_before = _sha(self.bare, "refs/heads/main")

        self.board.add(_patch_body("peer/edit-movable", sha_cand), author="disp_a")
        plan = _make_plan(self.bare, VERIFY_CHECK_BAD, batch_size=4, verifier_concurrency=1)
        train = MergeTrain(
            self.state, plan, self.board, "run_1",
            allowed_scopes={"disp_a": ["src/"]},
            protected_paths=["protected/"],
        )
        self.addCleanup(train.close)
        out = train.tick()

        self.assertEqual(out["merged"], 0)
        self.assertEqual(out["rejected"], 1)
        self.assertEqual(_sha(self.bare, "refs/heads/main"), main_before)
        rejs = [r for r in self.journal() if r["type"] == "rejected_scope_violation"]
        self.assertEqual(len(rejs), 1)
        self.assertEqual(rejs[0]["reason"], "protected_path_touched")
        self.assertIn("protected/movable.txt", rejs[0]["violations"])

    # -----------------------------------------------------------------------
    # Interaction regression: left + right each pass alone, fail together

    def test_bisection_rebuilds_sibling_on_new_main_for_interaction_regression(self):
        verify_interaction = [
            "python3", "-c",
            "import pathlib, sys; "
            "both = pathlib.Path('src/part_a.txt').exists() and pathlib.Path('src/part_b.txt').exists(); "
            "sys.exit(1 if both else 0)",
        ]
        sha_a = self.make_branch("peer/inter-a", {"src/part_a.txt": "a\n"})
        sha_b = self.make_branch("peer/inter-b", {"src/part_b.txt": "b\n"})
        self.board.add(_patch_body("peer/inter-a", sha_a))
        self.board.add(_patch_body("peer/inter-b", sha_b))

        plan = _make_plan(self.bare, verify_interaction, batch_size=4, verifier_concurrency=2)
        train = MergeTrain(self.state, plan, self.board, "run_1")
        self.addCleanup(train.close)
        out = train.tick()

        # A lands, B is rebuilt on top of A, re-verified, caught as incompatible, and fails.
        self.assertEqual(out["merged"], 1)
        self.assertEqual(out["failed"], 1)
        self.assertEqual(self.main_show("src/part_a.txt").returncode, 0)
        self.assertNotEqual(self.main_show("src/part_b.txt").returncode, 0)

    # -----------------------------------------------------------------------
    # Speculative pipeline: promotion on pass & zero-journal discard on failure

    def test_speculative_pipeline_promotes_on_pass_and_discards_cleanly_on_fail(self):
        # Part 1: Happy path — 4 branches with batchSize=2, maxSpeculativeBatches=1
        for idx in range(4):
            sha = self.make_branch("peer/spec-ok-%d" % idx, {"src/spec_%d.txt" % idx: "ok\n"})
            self.board.add(_patch_body("peer/spec-ok-%d" % idx, sha))

        plan = _make_plan(self.bare, VERIFY_CHECK_BAD, batch_size=2,
                          max_speculative=1, verifier_concurrency=2)
        train = MergeTrain(self.state, plan, self.board, "run_1")
        self.addCleanup(train.close)
        out = train.tick()

        self.assertEqual(out["merged"], 4)
        self.assertGreaterEqual(out["speculativePromoted"], 1)
        self.assertEqual(out["speculativeDiscarded"], 0)
        # Only 2 verify calls total for 2 batches (4 branches)!
        self.assertEqual(train._verify_calls, 2)

        # Part 2: Failure invalidation — Batch 0 fails (contains bad branch), Batch 1 is
        # speculative and must be discarded without writing stray journal records before
        # being rebuilt cleanly on the real main in the next drain round.
        sha_bad = self.make_branch("peer/spec-bad", {"src/REGRESSION_BAD_S.txt": "bad\n"})
        sha_g1 = self.make_branch("peer/spec-g1", {"src/sg1.txt": "1\n"})
        sha_g2 = self.make_branch("peer/spec-g2", {"src/sg2.txt": "2\n"})
        self.board.add(_patch_body("peer/spec-bad", sha_bad))
        self.board.add(_patch_body("peer/spec-g1", sha_g1))
        self.board.add(_patch_body("peer/spec-g2", sha_g2))

        out2 = train.tick()
        self.assertEqual(out2["failed"], 1)
        self.assertEqual(out2["merged"], 2)
        self.assertGreaterEqual(out2["speculativeDiscarded"], 1)
        self.assertEqual(self.main_show("src/sg1.txt").stdout.decode(), "1\n")
        self.assertEqual(self.main_show("src/sg2.txt").stdout.decode(), "2\n")
        self.assertNotEqual(self.main_show("src/REGRESSION_BAD_S.txt").returncode, 0)

    def test_speculative_pipeline_overlaps_assembly_with_primary_verification(self):
        for idx in range(4):
            sha = self.make_branch("peer/overlap-%d" % idx, {"src/ov_%d.txt" % idx: "ok\n"})
            self.board.add(_patch_body("peer/overlap-%d" % idx, sha))

        batch0_started = threading.Event()
        batch1_assembled = threading.Event()
        overlap_observed = {"value": False}
        call_counter = {"n": 0}
        counter_lock = threading.Lock()
        limits = {"cpuSeconds": 60, "memoryBytes": 1_073_741_824}

        class SynchronizingVerifier(LocalVerifier):
            def verify(self, source_repo, commit_sha):
                with counter_lock:
                    my_call = call_counter["n"]
                    call_counter["n"] += 1
                if my_call == 0:
                    # Signal that primary batch verification has started, then wait until
                    # speculative batch 1 finishes assembling on the scheduler thread.
                    batch0_started.set()
                    if not batch1_assembled.wait(timeout=10.0):
                        raise AssertionError("batch 1 assembly did not overlap batch 0 verify")
                return super().verify(source_repo, commit_sha)

        verifiers = [
            SynchronizingVerifier(
                "v-sync-%d" % idx, self.root / ("v-sync-%d" % idx),
                verify_command=VERIFY_CHECK_BAD, verify_timeout_ms=30000,
                verify_limits=limits,
            )
            for idx in range(2)
        ]
        pool = VerifierPool(verifiers)
        self.addCleanup(pool.close)

        def on_assembled(batch_index, _assembled):
            if batch_index == 1:
                # Wait briefly for worker thread to enter verify() on Batch 0, proving
                # Batch 0 was dispatched before Batch 1 finished assembling.
                overlap_observed["value"] = batch0_started.wait(timeout=5.0)
                batch1_assembled.set()

        plan = _make_plan(self.bare, VERIFY_CHECK_BAD, batch_size=2,
                          max_speculative=1, verifier_concurrency=2)
        train = MergeTrain(
            self.state, plan, self.board, "run_1",
            verifier_pool=pool,
            hooks={"on_batch_assembled": on_assembled},
        )
        out = train.tick()

        self.assertTrue(overlap_observed["value"])
        self.assertEqual(out["merged"], 4)
        self.assertEqual(out["speculativePromoted"], 1)
        self.assertEqual(train._verify_calls, 2)

    # -----------------------------------------------------------------------
    # File-backed bearerFile transport isolation

    def test_bearer_file_permissions_scoped_config_and_non_leakage(self):
        bad_token = self.root / "bad.token"
        bad_token.write_text("secret-token-value\n", encoding="utf-8")
        bad_token.chmod(0o644)
        plan = _make_plan(self.bare, VERIFY_CHECK_BAD)
        with self.assertRaises(Refusal) as raised:
            MergeTrain(self.state, plan, self.board, "run_1", bearer_file=bad_token)
        self.assertEqual(raised.exception.details.get("reason"),
                         "bearer_must_not_be_group_or_world_readable")

        good_token = self.root / "good.token"
        secret = "super-secret-merge-train-token-999"
        good_token.write_text(secret + "\n", encoding="utf-8")
        good_token.chmod(0o600)

        env_dump = self.root / "verifier-env.txt"
        verify_dump_env = [
            "python3", "-c",
            "import os, pathlib; pathlib.Path(%r).write_text('\\n'.join(f'{k}={v}' for k,v in os.environ.items()))"
            % str(env_dump),
        ]
        sha = self.make_branch("peer/auth-check", {"src/auth.txt": "ok\n"})
        self.board.add(_patch_body("peer/auth-check", sha))
        auth_plan = _make_plan(self.bare, verify_dump_env, batch_size=4, verifier_concurrency=1)
        train = MergeTrain(self.state, auth_plan, self.board, "run_1", bearer_file=good_token)
        self.addCleanup(train.close)
        out = train.tick()

        self.assertEqual(out["merged"], 1)
        # Ephemeral auth config files are cleaned up after git commands finish.
        auth_dir = self.state / "auth"
        if auth_dir.exists():
            self.assertEqual(list(auth_dir.iterdir()), [])
        # Token never leaked into verifier env, integrator.jsonl, or status file.
        self.assertNotIn(secret, env_dump.read_text(encoding="utf-8"))
        self.assertNotIn(secret, (self.state / "integrator.jsonl").read_text(encoding="utf-8"))
        self.assertNotIn(secret, (self.state / "integration-status.json").read_text(encoding="utf-8"))

    # -----------------------------------------------------------------------
    # Local read-only bare GitMirrorCache

    def test_git_mirror_cache_refresh_and_reference_clone(self):
        now_box = [100.0]
        cache = git_cache.GitMirrorCache(
            self.root / "mirror-cache", str(self.bare), clock=lambda: now_box[0]
        )
        first = cache.ensure_mirror()
        self.assertTrue(first["created"])
        self.assertTrue(first["refreshed"])

        # Within min_interval_s -> skips redundant fetch.
        now_box[0] = 110.0
        skipped = cache.refresh(min_interval_s=30.0)
        self.assertFalse(skipped["refreshed"])

        # Advance central repo, then refresh after interval -> picks up new commit.
        sha_new = self.make_branch("peer/mirror-branch", {"src/m.txt": "mirror\n"})
        now_box[0] = 145.0
        refreshed = cache.refresh(min_interval_s=30.0)
        self.assertTrue(refreshed["refreshed"])

        clone_target = self.root / "slot-clone"
        cloned = cache.clone_with_reference(clone_target, sha=sha_new)
        self.assertEqual(cloned["headSha"], sha_new)
        self.assertTrue(cloned["usesAlternates"])
        alternates = (clone_target / ".git" / "objects" / "info" / "alternates").read_text()
        self.assertIn(str(cache.mirror_dir), alternates)
        # Consumer's origin points to the central repo, never the local mirror.
        origin_url = _git(clone_target, "remote", "get-url", "origin").stdout.decode().strip()
        self.assertEqual(origin_url, str(self.bare))

        # Binding check runs before interval shortcut: a different remoteUrl is refused fail-closed.
        other_bare = self.root / "other-repo.git"
        subprocess.run(["git", "init", "-q", "--bare", str(other_bare)], check=True)
        wrong_cache = git_cache.GitMirrorCache(
            self.root / "mirror-cache", str(other_bare), clock=lambda: now_box[0]
        )
        with self.assertRaises(Refusal) as raised:
            wrong_cache.refresh(min_interval_s=300.0)
        self.assertEqual(raised.exception.code, "peer_git_cache_remote_mismatch")
        # Original mirror origin remains intact.
        mirror_origin = _git(cache.mirror_dir, "remote", "get-url", "origin").stdout.decode().strip()
        self.assertEqual(mirror_origin, str(self.bare))

    def test_git_mirror_cache_concurrent_cold_clones_share_single_mirror(self):
        cold_root = self.root / "cold-mirror-cache"
        barrier = threading.Barrier(2)
        results = [None, None]
        errors = []

        def worker(idx):
            try:
                cache = git_cache.GitMirrorCache(cold_root, str(self.bare), lock_timeout_s=30.0)
                barrier.wait(timeout=10.0)
                results[idx] = cache.clone_with_reference(
                    self.root / ("concurrent-slot-%d" % idx)
                )
            except Exception as error:  # noqa: BLE001
                errors.append(error)

        t0 = threading.Thread(target=worker, args=(0,))
        t1 = threading.Thread(target=worker, args=(1,))
        t0.start()
        t1.start()
        t0.join(timeout=30.0)
        t1.join(timeout=30.0)

        self.assertEqual(errors, [])
        self.assertIsNotNone(results[0])
        self.assertIsNotNone(results[1])
        self.assertEqual(results[0]["mirrorDir"], results[1]["mirrorDir"])
        self.assertTrue(results[0]["usesAlternates"])
        self.assertTrue(results[1]["usesAlternates"])
        self.assertEqual(results[0]["headSha"], results[1]["headSha"])

    # -----------------------------------------------------------------------
    # Standalone CLI entry point with validated operator scope policy

    def test_cli_main_once_enforces_operator_scope_policy(self):
        sha_ok = self.make_branch("peer/cli-ok", {"src/cli.txt": "cli\n"})
        sha_prot = self.make_branch("peer/cli-prot", {"protected/policy.cfg": "hacked\n"})
        sha_stranger = self.make_branch("peer/cli-stranger", {"src/stranger.txt": "no\n"})
        self.board.add(_patch_body("peer/cli-ok", sha_ok), author="disp_worker")
        self.board.add(_patch_body("peer/cli-prot", sha_prot), author="disp_worker")
        self.board.add(_patch_body("peer/cli-stranger", sha_stranger), author="disp_stranger")

        base_sha = _sha(self.bare, "refs/heads/main")
        plan_doc = {
            "schemaVersion": 2,
            "trialId": "trial-c2-cli",
            "task": {"prompt": "test", "promptSha256": plan_module.prompt_hash("test")},
            "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol"},
            "baseline": {"repo": str(self.work), "baseSha": base_sha, "scaffoldSha": base_sha},
            "members": [{"memberId": "peer-1", "group": "g0", "order": 0,
                         "grantRef": {"path": "/srv/grant.json", "sha256": "c" * 64}}],
            "limits": {"maxWorkers": 1, "controllerLimit": 1, "launchSkewMs": 0,
                       "startupTimeoutMs": 5000, "perWorkerDurationMs": 60000,
                       "trialDeadlineAt": "2999-01-01T00:00:00+00:00",
                       "stopGraceMs": 1000, "evaluatorDrainMs": 1000},
            "budget": {"maxSubmissions": 10},
            "board": {"enabled": True},
            "lifecycle": {"mode": "rolling_generation", "perGenerationDurationMs": 60000,
                          "maxGenerationsPerSlot": 2, "retireGraceMs": 1000,
                          "respawnCooldownMs": 1000, "silenceTimeoutMs": 60000,
                          "coldStartContextMaxBytes": 4096},
            "integration": _make_plan(self.bare, VERIFY_CHECK_BAD)["integration"],
            "evaluator": None,
            "selection": {"direction": "maximize",
                          "tieBreak": ["earliestAccepted", "candidateSha256"]},
        }
        plan_path = self.root / "plan.json"
        plan_path.write_text(json.dumps(plan_doc), encoding="utf-8")

        # Invalid policy with empty allow prefix is refused fail-closed.
        bad_policy_path = self.root / "bad-policy.json"
        bad_policy_path.write_text(json.dumps({
            "schemaVersion": 1,
            "allowedScopes": {"disp_worker": [""]},
            "protectedPaths": [],
        }), encoding="utf-8")
        with self.assertRaises(Refusal):
            merge_train.load_scope_policy(bad_policy_path)

        policy_path = self.root / "scope-policy.json"
        policy_path.write_text(json.dumps({
            "schemaVersion": 1,
            "allowedScopes": {"disp_worker": ["src/"]},
            "protectedPaths": ["protected/"],
        }), encoding="utf-8")

        cli_state = self.state / "cli"
        with mock.patch.object(merge_train, "NativeClient", return_value=self.board):
            rc = merge_train.main([
                "--state-dir", str(cli_state),
                "--plan", str(plan_path),
                "--scope-policy", str(policy_path),
                "--run-id", "run_1",
                "--once",
            ])
        self.assertEqual(rc, 0)
        self.assertEqual(self.main_show("src/cli.txt").stdout.decode(), "cli\n")
        self.assertEqual(self.main_show("protected/policy.cfg").stdout.decode(), "strict=true\n")
        self.assertNotEqual(self.main_show("src/stranger.txt").returncode, 0)
        cli_records = [json.loads(line) for line in
                       (cli_state / "integrator.jsonl").read_text(encoding="utf-8").splitlines()
                       if line.strip()]
        rejs = {r.get("sourceBranch"): r.get("reason")
                for r in cli_records if r["type"] == "rejected_scope_violation"}
        self.assertEqual(rejs, {
            "peer/cli-prot": "protected_path_touched",
            "peer/cli-stranger": "author_not_in_scope_policy",
        })


if __name__ == "__main__":
    unittest.main()
