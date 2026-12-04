"""The Worker-facing evaluator entry: bound identity, refusals and a public-only answer.

Issue #170's second half: the protocol had a `submit` operation but no Worker-facing way to call
it. These tests drive the real `peer_evaluator.py` as a subprocess — the way a Worker runs it —
against a real store, a real adapter and the fixture harness. They are D-level (no model, no
benchmark); what they prove is the entry's contract, not a deployment.

The identity is deliberately not taken from the Worker's own words: the Run owner writes a binding
into the member's worktree Git directory, and the entry reads it. Explicit flags may only agree with
that binding.
"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from peer_swarm import worker as worker_module
from peer_swarm.adapters.mls_bench import MlsBenchAdapter
from peer_swarm.evaluator import Evaluator

SWARM = Path(__file__).resolve().parents[2]
ENTRY = SWARM / "peer_evaluator.py"
FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "peer-evaluator"
HARNESS = FIXTURES / "harness.py"
BASELINE = FIXTURES / "baseline"
PROTECTED = (BASELINE / "src" / "kernel.py").read_text(encoding="utf-8")
EDITED = PROTECTED.replace("    work = 3\n", "    work = 3\n    work = 4\n")
OUTSIDE = PROTECTED.replace('return "must not change"', 'return "changed"')
ALLOWED = {"src/kernel.py": [[7, 10]]}


def evaluator_config(behavior="throughput"):
    return {
        "schemaVersion": 1,
        "adapter": {"name": "mls-bench", "version": 1},
        "score": {"direction": "maximize",
                  "tieBreak": ["earliestAccepted", "candidateSha256"]},
        "queue": {"maxOutstandingPerMember": 4, "maxQueueDepth": 16},
        "limits": {"wallSeconds": 10, "cpuSeconds": 8,
                   "memoryBytes": 512 * 1024 * 1024, "outputBytes": 8192, "threads": 1},
        "cpuAffinity": None,
        "isolation": {"tier": "tier1-cooperative"},
        "cutoff": {"drainSeconds": 5, "lateResultsArchived": True},
        "adapterConfig": {
            "harnessCommand": [sys.executable, str(HARNESS), "--repo", "{repo}",
                               "--output", "{output}", "--behavior", behavior],
            "formula": "throughput-v1",
            "editSurface": {"allowedLineRanges": dict(ALLOWED),
                            "allowedNewFiles": ["src/extra*.py"]},
        },
    }


def git(path, *args):
    completed = subprocess.run(["git"] + list(args), cwd=path, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, check=True)
    return completed.stdout.decode().strip()


def init_worktree(path):
    path.mkdir(parents=True, exist_ok=True)
    env = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@e", "PATH": os.environ.get("PATH", "")}
    subprocess.run(["git", "init", "-q"], cwd=path, check=True, env=env)
    shutil.copytree(BASELINE, path, dirs_exist_ok=True)
    subprocess.run(["git", "add", "-A"], cwd=path, check=True, env=env)
    subprocess.run(["git", "commit", "-q", "-m", "scaffold"], cwd=path, check=True, env=env)
    return path


class WorkerEntryTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.baseline = self.root / "baseline-copy"
        shutil.copytree(BASELINE, self.baseline)
        self.members = ("member-a", "member-b")
        self.worktrees = {member: init_worktree(self.root / ("worktree-" + member))
                          for member in self.members}
        self.config_path = self.root / "evaluator-config.json"
        self.config_path.write_text(json.dumps(evaluator_config()), encoding="utf-8")
        os.chmod(self.config_path, 0o600)

    # -- fixtures -------------------------------------------------------------------------

    def build(self, *, behavior="throughput", register=True, bind=True, cutoff_seconds=3600):
        store = self.root / "store"
        store.mkdir(mode=0o700)
        config = evaluator_config(behavior)
        # The Worker entry reads this file, so the bytes it hashes must be the bytes the trial was
        # registered with — that equality is exactly what `evaluator_config_mismatch` enforces.
        self.config_path.write_text(json.dumps(config), encoding="utf-8")
        os.chmod(self.config_path, 0o600)
        evaluator = Evaluator(store, config=config,
                              adapter=MlsBenchAdapter(config["adapterConfig"]),
                              config_path=str(self.config_path))
        if register:
            evaluator.register_trial(
                trial_id="trial-1", run_id="run-1", members=list(self.members),
                cutoff_at="2030-01-01T00:00:00+00:00",
                baseline_root=str(self.baseline),
                candidate_roots={member: str(self.worktrees[member]) for member in self.members})
        if bind:
            for member in self.members:
                worker_module.write_binding(
                    self.worktrees[member], trial_id="trial-1", run_id="run-1",
                    member_id=member, root=str(store), config=str(self.config_path))
        return evaluator

    def write_candidate(self, member="member-a", text=EDITED):
        (self.worktrees[member] / "src" / "kernel.py").write_text(text, encoding="utf-8")

    def run_entry(self, member="member-a", *args, worktree=None):
        worktree = Path(worktree or self.worktrees[member])
        completed = subprocess.run([sys.executable, str(ENTRY)] + list(args), cwd=worktree,
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, check=False)
        lines = [line for line in completed.stdout.decode().splitlines() if line.strip()]
        payload = json.loads(lines[-1]) if lines else None
        return completed.returncode, payload, completed.stderr.decode()

    # -- the happy path -------------------------------------------------------------------

    def test_a_worker_submits_and_reads_only_its_own_public_answer(self):
        evaluator = self.build(behavior="invalid")
        self.write_candidate()
        code, payload, _ = self.run_entry("member-a", "submit", "--request-id", "request-1",
                                          "--file", "src/kernel.py")
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["state"], "queued")
        self.assertEqual(payload["memberId"], "member-a")
        self.assertEqual(payload["claimed"], {"trusted": False, "scored": False})
        for field in ("process", "output", "sandbox", "store", "trial"):
            self.assertNotIn(field, payload)

        # The Worker submitted from its own process, so the trusted side rebuilds the admission
        # queue from the store before draining (a real scheduler does this at quiescence).
        evaluator.recover()
        evaluator.drain()
        code, status, _ = self.run_entry("member-a", "status")
        self.assertEqual(code, 0, status)
        self.assertEqual([row["submissionId"] for row in status["submissions"]],
                         [payload["submissionId"]])
        self.assertFalse(status["cutoffReached"])

        code, result, _ = self.run_entry("member-a", "result", "--submission",
                                         payload["submissionId"])
        self.assertEqual(code, 0, result)
        self.assertEqual(result["outcome"], "invalid")
        # The harness's own text may name hidden material; the Worker answer is a fixed label, while
        # the controller-facing record keeps the raw text.
        self.assertEqual(result["reason"], "harness_reported_invalid")
        self.assertNotIn("synthetic-invalid", json.dumps(result))
        archived = evaluator.archive_summary(trial_id="trial-1")
        self.assertEqual(archived["submissions"][0]["reason"], "synthetic-invalid")

    # -- refusals -------------------------------------------------------------------------

    def test_an_edit_outside_the_declared_surface_is_refused(self):
        self.build()
        self.write_candidate(text=OUTSIDE)
        code, payload, _ = self.run_entry("member-a", "submit", "--request-id", "request-1",
                                          "--file", "src/kernel.py")
        self.assertEqual(code, 1)
        self.assertEqual(payload["error"], "evaluator_edit_outside_surface")

    def test_a_submission_after_the_cutoff_is_refused(self):
        evaluator = self.build()
        evaluator.cutoff(trial_id="trial-1", reason="member done", member_id="member-a")
        self.write_candidate()
        code, payload, _ = self.run_entry("member-a", "submit", "--request-id", "request-1",
                                          "--file", "src/kernel.py")
        self.assertEqual(code, 1)
        self.assertEqual(payload["error"], "evaluator_cutoff_reached")

    def test_another_members_submission_is_not_addressable(self):
        evaluator = self.build()
        self.write_candidate("member-a")
        code, submitted, _ = self.run_entry("member-a", "submit", "--request-id", "request-1",
                                            "--file", "src/kernel.py")
        self.assertEqual(code, 0, submitted)
        evaluator.recover()
        evaluator.drain()
        code, payload, _ = self.run_entry("member-b", "result", "--submission",
                                          submitted["submissionId"])
        self.assertEqual(code, 1)
        self.assertEqual(payload["error"], "evaluator_member_mismatch")

    def test_explicit_identity_may_not_contradict_the_binding(self):
        self.build()
        self.write_candidate()
        code, payload, _ = self.run_entry("member-a", "submit", "--request-id", "request-1",
                                          "--file", "src/kernel.py", "--member", "member-b")
        self.assertEqual(code, 1)
        self.assertEqual(payload["error"], "evaluator_identity_conflict")

    def test_a_worker_without_a_binding_cannot_guess_its_identity(self):
        self.build(bind=False)
        self.write_candidate()
        code, payload, _ = self.run_entry("member-a", "submit", "--request-id", "request-1",
                                          "--file", "src/kernel.py")
        self.assertEqual(code, 1)
        self.assertEqual(payload["error"], "evaluator_binding_missing")

    def test_an_operator_may_pass_the_identity_explicitly(self):
        # A deployment whose controller could not write a binding (recorded as
        # `evaluator_binding_unwritten`) can still submit by naming the tuple and the store.
        self.build(bind=False)
        self.write_candidate()
        code, payload, _ = self.run_entry(
            "member-a", "submit", "--request-id", "request-1", "--file", "src/kernel.py",
            "--trial", "trial-1", "--run", "run-1", "--member", "member-a",
            "--root", str(self.root / "store"), "--config", str(self.config_path))
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["state"], "queued")

    def test_a_bound_worktree_whose_trial_was_never_registered_is_refused(self):
        self.build(register=False)
        self.write_candidate()
        code, payload, _ = self.run_entry("member-a", "submit", "--request-id", "request-1",
                                          "--file", "src/kernel.py")
        self.assertEqual(code, 1)
        self.assertEqual(payload["error"], "evaluator_trial_unknown")

    def test_the_trusted_controller_verbs_are_not_reachable(self):
        self.build()
        for verb in ("cutoff", "drain", "select", "freeze_selection", "record_hidden",
                     "archive_summary"):
            with self.subTest(verb=verb):
                code, payload, _ = self.run_entry("member-a", verb)
                self.assertEqual(code, 2)
                self.assertEqual(payload["error"], "evaluator_argv_invalid")

    # -- binding mechanics ----------------------------------------------------------------

    def test_a_repeated_binding_is_idempotent_and_a_different_one_is_refused(self):
        self.build()
        path = worker_module.binding_path(self.worktrees["member-a"], runner=None)
        self.assertEqual(path.name, worker_module.BINDING_FILE)
        self.assertTrue(path.is_file())
        # The binding lives in the worktree's own Git directory, not in the tree and not in the
        # repository's shared common directory.
        self.assertNotEqual(Path(git(self.worktrees["member-a"], "rev-parse", "--git-dir")
                                 ).resolve(), path)
        self.assertNotIn(str(path), git(self.worktrees["member-a"], "status", "--porcelain"))
        with self.assertRaises(Exception) as caught:
            worker_module.write_binding(self.worktrees["member-a"], trial_id="trial-1",
                                        run_id="run-1", member_id="member-b",
                                        root=str(self.root / "store"),
                                        config=str(self.config_path))
        self.assertEqual(getattr(caught.exception, "code", None), "evaluator_binding_conflict")


if __name__ == "__main__":
    unittest.main()
