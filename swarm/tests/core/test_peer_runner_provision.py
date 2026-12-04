"""Provisioning waits for the runtime to index a new worktree before anything addresses it.

Issue #173: `git worktree add` creates the directory, Orca indexes worktrees asynchronously, and a
`terminal create --worktree path:<new>` issued in between is refused with `selector_not_found`
(measured 40-200 s of index lag on a real host). These tests pin the deterministic half: the probe
uses the same selector a terminal will use, one shared bounded wait covers the wave, and a timeout
is a fail-closed refusal rather than a binding the next step cannot address.
"""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from peer_swarm.errors import Refusal
from peer_swarm.provision import GitProvisioner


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


class Clock:
    """A monotonic clock that advances only when the provisioner sleeps."""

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

        def ready(selector):
            path = Path(selector[len("path:"):])
            # The probe must address the worktree that already exists at the pinned scaffold, not
            # merely "the directory will exist at some point".
            self.assertTrue(path.is_dir(), selector)
            self.assertEqual(git(path, "rev-parse", "HEAD"), self.scaffold)
            seen.append(selector)
            rounds[selector] = rounds.get(selector, 0) + 1
            return rounds[selector] >= (3 if selector.endswith("peer-00") else 1)

        binding = self.provisioner(ready).provision(self.members(2), scaffold_sha=self.scaffold)
        rows = binding["worktrees"]
        self.assertEqual([row["state"] for row in rows], ["created", "created"])
        self.assertEqual([row["selector"] for row in rows],
                         ["path:" + row["path"] for row in rows])
        # One shared deadline: the second worktree resolves on the first round and does not restart
        # the wait, while the first one takes three rounds.
        self.assertEqual([row["readiness"]["probes"] for row in rows], [3, 1])
        self.assertEqual(rows[0]["readiness"]["waitedMs"], 10000)
        self.assertEqual(rows[1]["readiness"]["waitedMs"], 0)
        self.assertEqual(self.clock.sleeps, [5.0, 5.0])
        # One round probes every unresolved binding; the resolved one is not asked again.
        self.assertEqual(seen, [rows[0]["selector"], rows[1]["selector"],
                                rows[0]["selector"], rows[0]["selector"]])

    def test_a_worktree_the_runtime_never_indexes_is_refused_closed(self):
        with self.assertRaises(Refusal) as raised:
            self.provisioner(lambda selector: False, ready_timeout=7.0).provision(
                self.members(1), scaffold_sha=self.scaffold)
        refusal = raised.exception
        self.assertEqual(refusal.code, "peer_worktree_not_ready")
        self.assertEqual(refusal.details["memberIds"], ["peer-00"])
        self.assertEqual(refusal.details["timeoutSeconds"], 7.0)
        self.assertEqual(refusal.details["probes"], {"peer-00": 3})
        # The wait never sleeps past its own deadline: 5 s, then the remaining 2 s.
        self.assertEqual(self.clock.sleeps, [5.0, 2.0])

    def test_a_provisioner_without_a_readiness_probe_is_refused_before_any_effect(self):
        with self.assertRaises(Refusal) as raised:
            GitProvisioner(self.repo, self.work).provision(
                self.members(1), scaffold_sha=self.scaffold)
        self.assertEqual(raised.exception.code, "peer_provision_unavailable")
        self.assertEqual(raised.exception.details["reason"],
                         "worktree_readiness_probe_required")
        self.assertFalse((self.work / "worktrees").exists())

    def test_another_refusal_is_not_retried_as_an_index_delay(self):
        asked = []

        def ready(selector):
            asked.append(selector)
            raise Refusal("selector_ambiguous", selector=selector)

        with self.assertRaises(Refusal) as raised:
            self.provisioner(ready).provision(self.members(1), scaffold_sha=self.scaffold)
        self.assertEqual(raised.exception.code, "selector_ambiguous")
        self.assertEqual(len(asked), 1)
        self.assertEqual(self.clock.sleeps, [])

    def test_an_adopted_worktree_is_checked_too(self):
        self.provisioner(lambda selector: True).provision(self.members(1),
                                                          scaffold_sha=self.scaffold)
        asked = []
        binding = self.provisioner(lambda selector: asked.append(selector) or True).provision(
            self.members(1), scaffold_sha=self.scaffold)
        row = binding["worktrees"][0]
        self.assertEqual(row["state"], "adopted")
        self.assertEqual(asked, [row["selector"]])
        self.assertEqual(row["readiness"]["probes"], 1)

    def test_a_dirty_worktree_is_refused_before_the_runtime_is_asked(self):
        self.provisioner(lambda selector: True).provision(self.members(1),
                                                          scaffold_sha=self.scaffold)
        target = self.work / "worktrees" / "peer-00"
        (target / "scratch.txt").write_text("x", encoding="utf-8")
        asked = []
        with self.assertRaises(Refusal) as raised:
            self.provisioner(lambda selector: asked.append(selector) or True).provision(
                self.members(1), scaffold_sha=self.scaffold)
        self.assertEqual(raised.exception.code, "peer_worktree_dirty")
        self.assertEqual(asked, [])


if __name__ == "__main__":
    unittest.main()
