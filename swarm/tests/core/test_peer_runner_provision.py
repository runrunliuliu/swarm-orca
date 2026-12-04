"""Provisioning waits for the runtime to index a new worktree before anything addresses it.

Issue #173: `git worktree add` creates the directory, Orca indexes worktrees asynchronously, and a
`terminal create --worktree path:<new>` issued in between is refused with `selector_not_found`
(measured 40-200 s of index lag on a real host). These tests pin the deterministic half: the probe
uses the same selector a terminal will use, one shared bounded wait covers the wave, the budget is
enforced around every probe (not once per round), and a timeout is a fail-closed refusal rather
than a binding the next step cannot address.
"""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from peer_swarm.errors import Refusal
from peer_swarm.provision import GitProvisioner, materialize_scaffold


def git(path, *args):
    completed = subprocess.run(["git"] + list(args), cwd=path, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, check=True)
    return completed.stdout.decode().strip()


def init_repo(path):
    path.mkdir(parents=True, exist_ok=True)
    env = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@e", "PATH": os.environ.get("PATH", "")}
    subprocess.run(["git", "init", "-q"], cwd=path, check=True, env=env)
    subprocess.run(["git", "commit", "-q", "--allow-empty", "-m", "scaffold"], cwd=path,
                   check=True, env=env)


def identity(selector, path=None):
    path = path or selector[len("path:"):]
    return {"id": "repo::" + path, "path": path, "selector": "id:repo::" + path}


class Clock:
    """A monotonic clock that advances only when the provisioner sleeps or a probe says so."""

    def __init__(self):
        self.now = 0.0
        self.sleeps = []

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


class ProvisionTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.repo = self.root / "scaffold"
        init_repo(self.repo)
        self.scaffold = git(self.repo, "rev-parse", "HEAD")
        self.work = self.root / "work"
        self.work.mkdir(mode=0o700)
        self.clock = Clock()

    def members(self, count=1):
        return [{"memberId": "peer-%02d" % index, "group": "g%02d" % index, "order": 0}
                for index in range(count)]

    def provisioner(self, ready, **kwargs):
        return GitProvisioner(self.repo, self.work, ready=ready, clock=self.clock,
                              sleep=self.clock.sleep, **kwargs)

    def test_a_new_worktree_is_waited_for_until_the_runtime_resolves_it(self):
        seen = []
        rounds = {}
        timeouts = {}

        def ready(selector, *, timeout):
            path = Path(selector[len("path:"):])
            # The probe must address the worktree that already exists at the pinned scaffold, not
            # merely "the directory will exist at some point".
            self.assertTrue(path.is_dir(), selector)
            self.assertEqual(git(path, "rev-parse", "HEAD"), self.scaffold)
            seen.append(selector)
            timeouts.setdefault(selector, []).append(timeout)
            rounds[selector] = rounds.get(selector, 0) + 1
            needed = 3 if selector.endswith("peer-00") else 1
            return identity(selector) if rounds[selector] >= needed else None

        binding = self.provisioner(ready).provision(self.members(2), scaffold_sha=self.scaffold)
        rows = binding["worktrees"]
        self.assertEqual([row["state"] for row in rows], ["created", "created"])
        # One shared deadline: the second worktree resolves on the first round and does not restart
        # the wait, while the first one takes three rounds.
        self.assertEqual([row["readiness"]["probes"] for row in rows], [3, 1])
        self.assertEqual(rows[0]["readiness"]["waitedMs"], 10000)
        self.assertEqual(rows[1]["readiness"]["waitedMs"], 0)
        self.assertEqual(self.clock.sleeps, [5.0, 5.0])
        # One round probes every unresolved binding; the resolved one is not asked again.
        self.assertEqual(seen, ["path:" + rows[0]["path"], "path:" + rows[1]["path"],
                                "path:" + rows[0]["path"], "path:" + rows[0]["path"]])
        # Each probe is handed the budget still available, not the original timeout.
        self.assertEqual(timeouts["path:" + rows[0]["path"]], [300.0, 295.0, 290.0])
        # The verified full id replaces the path selector, and the path spelling stays as evidence.
        self.assertEqual([row["selector"] for row in rows],
                         ["id:repo::" + row["path"] for row in rows])
        self.assertEqual(rows[0]["readiness"]["requestedSelector"], "path:" + rows[0]["path"])
        self.assertEqual(rows[0]["readiness"]["resolvedSelector"], rows[0]["selector"])

    def test_a_worktree_the_runtime_never_indexes_is_refused_closed(self):
        with self.assertRaises(Refusal) as raised:
            self.provisioner(lambda selector, *, timeout: None, ready_timeout=7.0).provision(
                self.members(1), scaffold_sha=self.scaffold)
        refusal = raised.exception
        self.assertEqual(refusal.code, "peer_worktree_not_ready")
        self.assertEqual(refusal.details["memberIds"], ["peer-00"])
        self.assertEqual(refusal.details["timeoutSeconds"], 7.0)
        self.assertEqual(refusal.details["probes"], {"peer-00": 2})
        # The wait never sleeps past its own deadline: 5 s, then the remaining 2 s; the probe that
        # would start exactly at the deadline is not started.
        self.assertEqual(self.clock.sleeps, [5.0, 2.0])

    def test_a_probe_that_outlives_the_deadline_is_not_a_success(self):
        # The reviewer's reproduction: the old loop checked the clock only after a whole round, so
        # a 301 s probe under a 300 s budget was accepted and recorded as readiness.
        def ready(selector, *, timeout):
            self.clock.now = 301.0
            return identity(selector)

        row = {"memberId": "peer-00", "selector": "path:/w"}
        with self.assertRaises(Refusal) as raised:
            self.provisioner(ready, ready_timeout=300.0)._await_ready([row])
        self.assertEqual(raised.exception.code, "peer_worktree_not_ready")
        self.assertEqual(raised.exception.details["memberIds"], ["peer-00"])
        self.assertEqual(raised.exception.details["probes"], {"peer-00": 1})
        self.assertNotIn("readiness", row)
        self.assertEqual(row["selector"], "path:/w")

    def test_a_slow_probe_stops_the_wait_before_later_members_are_probed(self):
        probed = []

        def ready(selector, *, timeout):
            probed.append(selector)
            if selector.endswith("peer-00"):
                return identity(selector)
            self.clock.now = 400.0  # one probe outlives the 300 s shared budget
            return identity(selector)

        rows = [{"memberId": "peer-00", "selector": "path:/w/peer-00"},
                {"memberId": "peer-01", "selector": "path:/w/peer-01"},
                {"memberId": "peer-02", "selector": "path:/w/peer-02"}]
        with self.assertRaises(Refusal) as raised:
            self.provisioner(ready)._await_ready(rows)
        refusal = raised.exception
        self.assertEqual(refusal.code, "peer_worktree_not_ready")
        # The expired success (peer-01) and the untouched later member are both unresolved, and
        # peer-02 was never probed after the deadline had passed.
        self.assertEqual(refusal.details["memberIds"], ["peer-01", "peer-02"])
        self.assertEqual(probed, ["path:/w/peer-00", "path:/w/peer-01"])
        self.assertNotIn("readiness", rows[1])
        self.assertNotIn("readiness", rows[2])

    def test_a_probe_that_finishes_exactly_at_the_deadline_is_accepted(self):
        def ready(selector, *, timeout):
            self.clock.now = 300.0
            return identity(selector)

        row = {"memberId": "peer-00", "selector": "path:/w"}
        self.provisioner(ready, ready_timeout=300.0)._await_ready([row])
        self.assertEqual(row["readiness"]["waitedMs"], 300000)
        self.assertEqual(row["selector"], "id:repo::/w")

    def test_a_success_one_millisecond_past_the_deadline_is_refused(self):
        def ready(selector, *, timeout):
            self.clock.now = 300.001
            return identity(selector)

        row = {"memberId": "peer-00", "selector": "path:/w"}
        with self.assertRaises(Refusal) as raised:
            self.provisioner(ready, ready_timeout=300.0)._await_ready([row])
        self.assertEqual(raised.exception.code, "peer_worktree_not_ready")
        self.assertNotIn("readiness", row)

    def test_a_truthy_probe_answer_without_a_selector_is_not_readiness(self):
        def ready(selector, *, timeout):
            return {"path": "/w"}  # truthy, but it cannot be addressed as an identity

        row = {"memberId": "peer-00", "selector": "path:/w"}
        with self.assertRaises(Refusal) as raised:
            self.provisioner(ready, ready_timeout=5.0)._await_ready([row])
        self.assertEqual(raised.exception.code, "peer_worktree_not_ready")
        self.assertEqual(row["selector"], "path:/w")

    def test_a_provisioner_without_a_readiness_probe_is_refused_before_any_effect(self):
        with self.assertRaises(Refusal) as raised:
            GitProvisioner(self.repo, self.work).provision(
                self.members(1), scaffold_sha=self.scaffold)
        self.assertEqual(raised.exception.code, "peer_provision_unavailable")
        self.assertEqual(raised.exception.details["reason"],
                         "worktree_readiness_probe_required")
        self.assertFalse((self.work / "worktrees").exists())

    def test_non_finite_or_non_positive_timing_inputs_are_refused(self):
        invalid = (float("nan"), float("inf"), float("-inf"), 0, 0.0, -1, None, "soon")
        for field in ("ready_timeout", "ready_poll"):
            for value in invalid:
                with self.subTest(field=field, value=value):
                    kwargs = {field: value}
                    with self.assertRaises(Refusal) as raised:
                        GitProvisioner(self.repo, self.work, ready=lambda s, timeout: None,
                                       **kwargs)
                    self.assertEqual(raised.exception.code, "peer_provision_unavailable")
                    self.assertEqual(raised.exception.details["field"],
                                     "worktreeReadyTimeout" if field == "ready_timeout"
                                     else "worktreeReadyPoll")

    def test_another_refusal_is_not_retried_as_an_index_delay(self):
        asked = []

        def ready(selector, *, timeout):
            asked.append(selector)
            raise Refusal("selector_ambiguous", selector=selector)

        with self.assertRaises(Refusal) as raised:
            self.provisioner(ready).provision(self.members(1), scaffold_sha=self.scaffold)
        self.assertEqual(raised.exception.code, "selector_ambiguous")
        self.assertEqual(len(asked), 1)
        self.assertEqual(self.clock.sleeps, [])

    def test_an_adopted_worktree_is_checked_too(self):
        self.provisioner(lambda selector, *, timeout: identity(selector)).provision(
            self.members(1), scaffold_sha=self.scaffold)
        asked = []
        binding = self.provisioner(
            lambda selector, *, timeout: asked.append(selector) or identity(selector)).provision(
                self.members(1), scaffold_sha=self.scaffold)
        row = binding["worktrees"][0]
        self.assertEqual(row["state"], "adopted")
        self.assertEqual(asked, ["path:" + row["path"]])
        self.assertEqual(row["readiness"]["probes"], 1)

    def test_a_dirty_worktree_is_refused_before_the_runtime_is_asked(self):
        self.provisioner(lambda selector, *, timeout: identity(selector)).provision(
            self.members(1), scaffold_sha=self.scaffold)
        target = self.work / "worktrees" / "peer-00"
        (target / "scratch.txt").write_text("x", encoding="utf-8")
        asked = []
        def ready(selector, *, timeout):
            asked.append(selector)
            return identity(selector)

        with self.assertRaises(Refusal) as raised:
            self.provisioner(ready).provision(self.members(1), scaffold_sha=self.scaffold)
        self.assertEqual(raised.exception.code, "peer_worktree_dirty")
        self.assertEqual(asked, [])


class ScaffoldCopyTest(unittest.TestCase):
    """The evaluator's pinned baseline: exactly the committed scaffold, as a plain directory.

    A member's worktree is the wrong source (the Worker edits it, and every registration replay
    re-reads the baseline), so the scheduler copies the pinned commit once. These assertions are about
    that copy: the pinned content, no `.git` link file, no untracked leftovers, and a refusal for
    anything the evaluator would refuse later.
    """

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.repo = self.root / "scaffold"
        init_repo(self.repo)
        (self.repo / "src").mkdir()
        (self.repo / "src" / "kernel.py").write_text("work = 1\n", encoding="utf-8")
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "scaffold")
        self.scaffold = git(self.repo, "rev-parse", "HEAD")

    def test_the_copy_holds_the_pinned_files_and_no_git_link(self):
        target = self.root / "baseline.v1"
        prepared = materialize_scaffold(self.repo, self.scaffold, target)
        self.assertEqual(prepared["path"], str(target))
        self.assertEqual(prepared["files"], 1)
        self.assertEqual((target / "src" / "kernel.py").read_text(encoding="utf-8"), "work = 1\n")
        self.assertFalse((target / ".git").exists())
        self.assertRegex(prepared["sha256"], r"^[0-9a-f]{64}$")
        # Re-preparing the same commit is idempotent: one file, same digest.
        again = materialize_scaffold(self.repo, self.scaffold, target)
        self.assertEqual(again["sha256"], prepared["sha256"])

    def test_uncommitted_files_are_not_part_of_the_copy(self):
        (self.repo / "scratch.txt").write_text("x", encoding="utf-8")
        target = self.root / "baseline.v1"
        materialize_scaffold(self.repo, self.scaffold, target)
        self.assertFalse((target / "scratch.txt").exists())

    def test_an_unpinnable_scaffold_is_refused_by_name(self):
        with self.assertRaises(Refusal) as raised:
            materialize_scaffold(self.repo, "0" * 40, self.root / "baseline.v1")
        self.assertEqual(raised.exception.code, "peer_provision_failed")

    def test_a_symlink_in_the_scaffold_is_refused(self):
        (self.repo / "link.py").symlink_to(self.repo / "src" / "kernel.py")
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "link")
        pinned = git(self.repo, "rev-parse", "HEAD")
        with self.assertRaises(Refusal) as raised:
            materialize_scaffold(self.repo, pinned, self.root / "baseline.v1")
        self.assertEqual(raised.exception.code, "peer_provision_failed")
        self.assertEqual(raised.exception.details.get("reason"), "scaffold_symlink")
        self.assertFalse((self.root / "baseline.v1").exists())



if __name__ == "__main__":
    unittest.main()
