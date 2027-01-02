"""peer_swarm.merge_train GitHub (`gh api`) PR provider (issue #747).

The git side is real (`git init --bare` + working clone + pre-receive guard);
the GitHub side is an injectable `gh api` runner (`FakeGitHub`) that performs a
real `git merge --no-ff` into `main` on PUT .../merge. Covers request shape,
GH_PROMPT_DISABLED, pagination/404/merged normalization, plan fail-closed
provider selection, serial hosted merges, API status mapping, conflict
isolation, trailer lost-response reconcile and landing-tree proof.
"""

import json
import re
import subprocess
import tempfile
import unittest
import urllib.parse
from pathlib import Path

from peer_swarm import plan as plan_module
from peer_swarm.errors import Refusal
from peer_swarm.github import GitHubError, GitHubPrClient
from peer_swarm.integrator import install_pre_receive_hook
from peer_swarm.merge_train import MergeTrain

from core.test_peer_integrator_forgejo import VERIFY_OK

REPOSITORY = "owner/repo"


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


class FakeGitHub:
    """In-memory GitHub: PR table plus a merge hook that mutates the real bare repo."""

    def __init__(self, work, repository=REPOSITORY):
        self.work = work
        self.repository = repository
        self.pulls = {}
        self.next_number = 1
        self.calls = []
        self.merge_calls = []
        self.merge_failures = {}
        self.lost_numbers = set()
        self.merge_strategy = "merge"

    def add_pull(self, branch, sha, *, title="github work", base="main",
                 repo=None):
        number = self.next_number
        self.next_number += 1
        self.pulls[number] = {
            "number": number, "title": title, "state": "open",
            "merged_at": None,
            "html_url": "https://github.com/%s/pull/%d" % (self.repository, number),
            "head": {"ref": branch, "sha": sha,
                     "repo": {"full_name": repo or self.repository}},
            "base": {"ref": base}}
        return self.pulls[number]

    def open_pulls(self):
        return [p for p in self.pulls.values() if p["state"] == "open"]

    @staticmethod
    def _completed(argv, returncode, stdout="", stderr=""):
        return subprocess.CompletedProcess(argv, returncode, stdout, stderr)

    @staticmethod
    def _ok(argv, payload):
        return FakeGitHub._completed(argv, 0, json.dumps(payload), "")

    @staticmethod
    def _err(argv, status, detail):
        return FakeGitHub._completed(
            argv, 1, "",
            "gh: %s (HTTP %d)" % (detail, status) if status else detail)

    def runner(self, argv, *, env, timeout):
        self.calls.append({"argv": list(argv), "env": dict(env),
                           "timeout": timeout})
        endpoint = argv[2] if len(argv) > 2 else ""
        method = "GET"
        fields = {}
        index = 3
        while index < len(argv):
            if argv[index] == "--method":
                method = argv[index + 1]
                index += 2
                continue
            if argv[index] in ("-f", "-F", "--field") and index + 1 < len(argv):
                key, value = argv[index + 1].split("=", 1)
                fields[key] = value
                index += 2
                continue
            index += 1
        prefix = "/repos/%s/pulls" % urllib.parse.quote(
            self.repository, safe="/")
        parsed = urllib.parse.urlparse(endpoint)
        path, query = parsed.path, urllib.parse.parse_qs(parsed.query)
        if method == "GET" and path == prefix:
            state = (query.get("state") or ["open"])[0]
            pulls = list(self.pulls.values()) if state != "open" \
                else self.open_pulls()
            page = int((query.get("page") or ["1"])[0])
            per_page = int((query.get("per_page") or ["50"])[0])
            start = (page - 1) * per_page
            return self._ok(argv, pulls[start:start + per_page])
        match = re.fullmatch(re.escape(prefix) + r"/(\d+)", path)
        if method == "GET" and match:
            pull = self.pulls.get(int(match.group(1)))
            return self._ok(argv, pull) if pull else self._err(argv, 404, "not found")
        match = re.fullmatch(re.escape(prefix) + r"/(\d+)/merge", path)
        if method == "PUT" and match:
            return self._merge(int(match.group(1)), fields, argv)
        return self._err(argv, 404, "not found")

    def _merge(self, number, fields, argv):
        pull = self.pulls.get(number)
        if pull is None:
            return self._err(argv, 404, "pull not found")
        if number in self.merge_failures:
            return self._err(argv, self.merge_failures[number], "injected failure")
        if pull["state"] != "open":
            return self._err(argv, 405, "pull request is not open")
        if fields.get("sha") != pull["head"]["sha"]:
            return self._err(argv, 409, "head commit changed")
        title = fields.get("commit_title") or "merge"
        body = fields.get("commit_message") or ""
        message = title + ("\n\n" + body if body else "")
        _git(self.work, "fetch", "-q", "origin")
        _git(self.work, "checkout", "-q", "--detach", "origin/main")
        merge_args = ["-c", "user.email=github@example.invalid",
                      "-c", "user.name=github", "merge", "--no-ff", "-q"]
        if self.merge_strategy == "ours":
            merge_args += ["-s", "ours"]
        _git(self.work, *merge_args, "-m", message, fields["sha"])
        _git(self.work, "push", "-q", "origin", "HEAD:refs/heads/main")
        pull["state"] = "closed"
        pull["merged_at"] = "2024-01-01T00:00:00Z"
        self.merge_calls.append({"number": number, "fields": dict(fields),
                                 "message": message})
        if number in self.lost_numbers:
            return self._err(argv, 500, "response lost after merge")
        return self._ok(argv, {"merged": True, "sha": fields.get("sha"),
                               "message": "Pull Request successfully merged"})


class GitHubClientTests(unittest.TestCase):
    def test_request_shape_env_and_normalization(self):
        calls = []

        def runner(argv, *, env, timeout):
            calls.append({"argv": list(argv), "env": dict(env),
                          "timeout": timeout})
            endpoint = argv[2]
            if endpoint.endswith("/pulls/9"):
                return subprocess.CompletedProcess(
                    argv, 1, "", "gh: Not Found (HTTP 404)")
            if endpoint.endswith("/merge"):
                return subprocess.CompletedProcess(argv, 0, '{"merged": true}', "")
            payload = [{"number": 7, "state": "open", "merged_at": None,
                        "head": {"ref": "peer/a", "sha": "a" * 40},
                        "base": {"ref": "main"}}]
            return subprocess.CompletedProcess(argv, 0, json.dumps(payload), "")

        client = GitHubPrClient(REPOSITORY, runner=runner)
        pulls = client.list_open_pulls(page=2, limit=50)
        self.assertEqual(calls[0]["argv"], [
            "gh", "api", "/repos/owner/repo/pulls?state=open&per_page=50&page=2",
            "--method", "GET"])
        self.assertEqual(calls[0]["env"]["GH_PROMPT_DISABLED"], "1")
        self.assertEqual(pulls[0]["index"], 7)
        self.assertIs(pulls[0]["merged"], False)
        self.assertIsNone(client.get_pull(9))
        client.merge_pull_request(
            7, head_sha="a" * 40,
            message="Peer Swarm merge train merge\n\nPeer-Source-Sha: %s\n"
                    % ("a" * 40))
        merge_argv = calls[-1]["argv"]
        self.assertEqual(merge_argv[1:3], ["api", "/repos/owner/repo/pulls/7/merge"])
        self.assertIn("--method", merge_argv)
        self.assertEqual(merge_argv[merge_argv.index("--method") + 1], "PUT")
        pairs = {}
        for i, arg in enumerate(merge_argv):
            if arg == "-f" and i + 1 < len(merge_argv):
                key, value = merge_argv[i + 1].split("=", 1)
                pairs[key] = value
        self.assertEqual(pairs["merge_method"], "merge")
        self.assertEqual(pairs["sha"], "a" * 40)
        self.assertEqual(pairs["commit_title"], "Peer Swarm merge train merge")
        self.assertIn("Peer-Source-Sha: " + "a" * 40, pairs["commit_message"])

    def test_http_status_preserved_and_transport_is_none(self):
        for status in (401, 403, 405, 409):
            def runner(argv, *, env, timeout, status=status):
                return subprocess.CompletedProcess(
                    argv, 1, "", "gh: denied (HTTP %d)" % status)
            client = GitHubPrClient(REPOSITORY, runner=runner)
            with self.assertRaises(GitHubError) as caught:
                client.get_pull(1)
            self.assertEqual(caught.exception.status, status)

        def transport(argv, *, env, timeout):
            raise OSError("gh missing")
        with self.assertRaises(GitHubError) as caught:
            GitHubPrClient(REPOSITORY, runner=transport).get_pull(1)
        self.assertIsNone(caught.exception.status)

        def no_http(argv, *, env, timeout):
            return subprocess.CompletedProcess(argv, 1, "", "connection reset")
        with self.assertRaises(GitHubError) as caught:
            GitHubPrClient(REPOSITORY, runner=no_http).get_pull(1)
        self.assertIsNone(caught.exception.status)


class GitHubPlanValidationTests(unittest.TestCase):
    def _document(self):
        prompt = "Optimise the kernel."
        return {
            "schemaVersion": 2, "trialId": "trial-github",
            "task": {"prompt": prompt,
                     "promptSha256": plan_module.prompt_hash(prompt)},
            "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.4"},
            "baseline": {"repo": "/srv/scaffold", "baseSha": "a" * 40,
                         "scaffoldSha": "b" * 40},
            "members": [{"memberId": "peer-00", "group": "g0", "order": 0,
                         "role": "builder",
                         "grantRef": {"path": "/srv/grant.json",
                                      "sha256": "c" * 64}}],
            "limits": {"maxWorkers": 1, "controllerLimit": 1,
                       "launchSkewMs": 30_000, "startupTimeoutMs": 120_000,
                       "perWorkerDurationMs": 3_600_000,
                       "trialDeadlineAt": "2999-01-01T00:00:00+00:00",
                       "stopGraceMs": 30_000, "evaluatorDrainMs": 60_000},
            "budget": {"maxSubmissions": 4},
            "board": {"enabled": True},
            "lifecycle": {"mode": "rolling_generation",
                          "perGenerationDurationMs": 60_000,
                          "maxGenerationsPerSlot": 2,
                          "retireGraceMs": 1_000, "respawnCooldownMs": 0,
                          "silenceTimeoutMs": 60_000,
                          "coldStartContextMaxBytes": 16_384},
            "evaluator": None,
            "selection": {"direction": "maximize",
                          "tieBreak": ["earliestAccepted", "candidateSha256"]},
            "integration": {
                "enabled": True, "remoteUrl": "http://127.0.0.1:3000/o/r.git",
                "mainBranch": "main", "branchPrefix": "peer/",
                "verifyCommand": ["true"], "verifyTimeoutMs": 5_000,
                "verifyLimits": {"cpuSeconds": 30, "memoryBytes": 268435456},
                "mergeStrategy": "rebase_ff_only", "maxQueueDepth": 8,
                "github": {"repository": REPOSITORY}},
        }

    def test_github_accepted_and_ambiguous_refused(self):
        plan_module.validate(self._document())
        both = self._document()
        both["integration"]["forgejo"] = {
            "apiUrl": "http://127.0.0.1:9", "repository": REPOSITORY}
        with self.assertRaises(Refusal):
            plan_module.validate(both)
        bad = self._document()
        bad["integration"]["github"]["repository"] = "no-slash"
        with self.assertRaises(Refusal):
            plan_module.validate(bad)
        unknown = self._document()
        unknown["integration"]["github"]["token"] = "x"
        with self.assertRaises(Refusal):
            plan_module.validate(unknown)


class GitHubMergeTrainCase(unittest.TestCase):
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
        self.github = FakeGitHub(self.work)
        self.state = self.root / "state"
        self.plan = {"integration": {
            "enabled": True, "remoteUrl": str(self.bare), "mainBranch": "main",
            "branchPrefix": "peer/", "verifyCommand": VERIFY_OK,
            "verifyTimeoutMs": 120000,
            "verifyLimits": {"cpuSeconds": 120, "memoryBytes": 1073741824},
            "mergeStrategy": "rebase_ff_only", "maxQueueDepth": 8,
            "github": {"repository": REPOSITORY},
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

    def make_train(self, *, pr_source=None, publish_guard=None, native=None,
                   run_ids=None):
        client = GitHubPrClient(REPOSITORY, runner=self.github.runner)
        return MergeTrain(
            self.state, self.plan, native, run_ids if run_ids is not None else [],
            pr_source=pr_source, publish_guard=publish_guard, pr_client=client)

    def journal(self):
        path = self.state / "integrator.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines()
                if line.strip()]

    def records(self, kind):
        return [r for r in self.journal() if r.get("type") == kind]

    def test_github_open_pulls_enqueue_and_merge_serially(self):
        sha_a = self.make_branch("peer/a", {"file_a.txt": "alpha\n"})
        sha_b = self.make_branch("peer/b", {"file_b.txt": "beta\n"})
        pull_a = self.github.add_pull("peer/a", sha_a, title="pr a")
        pull_b = self.github.add_pull("peer/b", sha_b, title="pr b")
        self.github.add_pull("peer/c", "0" * 40, base="release")
        self.github.add_pull("feature/x", sha_a)
        self.github.add_pull("peer/fork", sha_b, repo="other/repo")
        train = self.make_train()
        outcomes = train.tick()
        self.assertEqual(outcomes["enqueued"], 2)
        self.assertEqual(outcomes["merged"], 2)
        self.assertEqual(outcomes["failed"], 0)
        enqueued = self.records("patch_summary_enqueued")
        self.assertEqual(len(enqueued), 2)
        self.assertTrue(all(r["via"] == "github_pr" for r in enqueued))
        self.assertTrue(all(r["runId"] == "github" for r in enqueued))
        merges = self.records("merge_ok")
        self.assertEqual(len(merges), 2)
        for record in merges:
            self.assertEqual(record["via"], "github_merge")
            self.assertIn(record["prIndex"], (pull_a["number"], pull_b["number"]))
        self.assertEqual(_git(self.bare, "show", "main:file_a.txt").stdout,
                         b"alpha\n")
        self.assertEqual(_git(self.bare, "show", "main:file_b.txt").stdout,
                         b"beta\n")
        log = _git(self.bare, "log", "--min-parents=2", "--format=%B",
                   "main").stdout.decode()
        self.assertEqual(log.count("Peer-Source-Sha:"), 2)
        again = train.tick()
        self.assertEqual(again["enqueued"], 0)
        self.assertEqual(again["merged"], 0)
        self.assertEqual(len(self.records("merge_ok")), 2)

    def test_mixed_board_and_github_pr_sources_both_land(self):
        from core.test_peer_integrator import FakeBoard
        board = FakeBoard()
        sha_board = self.make_branch("peer/board", {"board.txt": "board\n"})
        board.add("branch=peer/board\nhead_sha=%s\nevidence=pytest -q\n"
                  % sha_board, author="disp_worker_ok")
        sha_pr = self.make_branch("peer/prsrc", {"pr.txt": "pr\n"})
        pull = self.github.add_pull("peer/prsrc", sha_pr)
        client = GitHubPrClient(REPOSITORY, runner=self.github.runner)
        train = MergeTrain(self.state, self.plan, board, ["run_board"],
                           pr_client=client)
        outcomes = train.tick()
        self.assertEqual(outcomes["enqueued"], 2)
        self.assertEqual(outcomes["merged"], 2)
        kinds = {r.get("via") for r in self.records("merge_ok")}
        self.assertIn("github_merge", kinds)
        self.assertTrue(any(r.get("via") is None for r in self.records("merge_ok")))
        self.assertEqual(_git(self.bare, "show", "main:board.txt").stdout,
                         b"board\n")
        self.assertEqual(_git(self.bare, "show", "main:pr.txt").stdout, b"pr\n")
        self.assertEqual(pull["state"], "closed")

    def test_head_change_409_and_api_rejections_preserve_status(self):
        # 409: the hosted merge's optimistic `sha` lock sees a different PR head.
        sha_stale = self.make_branch("peer/real", {"real.txt": "real\n"})
        stale = self.github.add_pull("peer/stale", "f" * 40, base="release")
        # 405/401/403: provider-side merge refusals on otherwise valid PRs.
        sha_405 = self.make_branch("peer/notmergeable", {"nm.txt": "nm\n"})
        pull_405 = self.github.add_pull("peer/notmergeable", sha_405, base="release")
        sha_401 = self.make_branch("peer/revoked1", {"r1.txt": "r1\n"})
        pull_401 = self.github.add_pull("peer/revoked1", sha_401, base="release")
        sha_403 = self.make_branch("peer/revoked2", {"r2.txt": "r2\n"})
        pull_403 = self.github.add_pull("peer/revoked2", sha_403, base="release")
        self.github.merge_failures = {pull_405["number"]: 405,
                                      pull_401["number"]: 401,
                                      pull_403["number"]: 403}

        def source():
            return [
                {"postId": "auto-evolve:stale:%s" % sha_stale,
                 "runId": "auto-evolve", "seq": 1, "via": "auto_evolve_pr",
                 "prIndex": stale["number"], "sourceBranch": "peer/real",
                 "sourceSha": sha_stale, "baseRef": "main"},
                {"postId": "auto-evolve:nm:%s" % sha_405,
                 "runId": "auto-evolve", "seq": 2, "via": "auto_evolve_pr",
                 "prIndex": pull_405["number"], "sourceBranch": "peer/notmergeable",
                 "sourceSha": sha_405, "baseRef": "main"},
                {"postId": "auto-evolve:r1:%s" % sha_401,
                 "runId": "auto-evolve", "seq": 3, "via": "auto_evolve_pr",
                 "prIndex": pull_401["number"], "sourceBranch": "peer/revoked1",
                 "sourceSha": sha_401, "baseRef": "main"},
                {"postId": "auto-evolve:r2:%s" % sha_403,
                 "runId": "auto-evolve", "seq": 4, "via": "auto_evolve_pr",
                 "prIndex": pull_403["number"], "sourceBranch": "peer/revoked2",
                 "sourceSha": sha_403, "baseRef": "main"}]

        train = self.make_train(pr_source=source)
        outcomes = train.tick()
        self.assertEqual(outcomes["merged"], 0)
        self.assertEqual(outcomes["failed"], 4)
        fails = self.records("merge_fail")
        self.assertEqual(len(fails), 4)
        details = {f["sourceSha"]: f.get("detail", "") for f in fails}
        self.assertIn("409", details[sha_stale])
        self.assertIn("405", details[sha_405])
        self.assertIn("401", details[sha_401])
        self.assertIn("403", details[sha_403])
        self.assertTrue(all(f["reason"] == "github_merge_rejected" for f in fails))
        self.assertEqual(self.github.merge_calls, [])

    def test_conflicting_github_pr_is_isolated_without_blocking_others(self):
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
        self.github.add_pull("peer/bad", bad, title="bad")
        good_pull = self.github.add_pull("peer/good", good, title="good")
        train = self.make_train()
        outcomes = train.tick()
        self.assertEqual(outcomes["conflicts"], 1)
        self.assertEqual(outcomes["merged"], 1)
        self.assertEqual(outcomes["failed"], 0)
        self.assertEqual(_git(self.bare, "show", "main:good.txt").stdout,
                         b"good\n")
        conflict = self.records("merge_conflict")
        self.assertEqual(len(conflict), 1)
        self.assertEqual(conflict[0]["sourceSha"], bad)
        self.assertEqual(good_pull["state"], "closed")

    def test_lost_merge_response_reconciles_via_peer_source_sha_trailer(self):
        sha = self.make_branch("peer/lost", {"lost.txt": "lost\n"})
        pull = self.github.add_pull("peer/lost", sha)
        train = MergeTrain(self.state, self.plan, None, [],
                           pr_client=GitHubPrClient(REPOSITORY,
                                                     runner=self.github.runner))
        train.journal.append({
            "type": "patch_summary_enqueued",
            "postId": "github:pr:%d:%s" % (pull["number"], sha),
            "runId": "github", "seq": pull["number"], "via": "github_pr",
            "prIndex": pull["number"], "sourceBranch": "peer/lost",
            "sourceSha": sha, "authorDispatchId": None,
            "title": pull["title"]})
        _git(self.work, "fetch", "-q", "origin")
        _git(self.work, "checkout", "-q", "--detach", "origin/main")
        _git(self.work, "-c", "user.email=github@example.invalid",
             "-c", "user.name=github",
             "merge", "--no-ff", "-q",
             "-m", "Peer Swarm merge train merge",
             "-m", "Peer-Source-Sha: %s" % sha, sha)
        _git(self.work, "push", "-q", "origin", "HEAD:refs/heads/main")
        pull["state"] = "closed"
        pull["merged_at"] = "2024-01-01T00:00:00Z"
        outcomes = train.tick()
        self.assertEqual(outcomes["reconciled"], 1)
        self.assertEqual(outcomes["merged"], 0)
        merges = self.records("merge_ok")
        self.assertEqual(len(merges), 1)
        self.assertEqual(merges[0]["via"], "trailer_scan")
        self.assertTrue(merges[0]["reconciled"])
        self.assertEqual(merges[0]["newMainSha"], _sha(self.bare, "main"))

    def test_landing_tree_mismatch_is_merge_fail(self):
        self.github.merge_strategy = "ours"
        sha = self.make_branch("peer/mismatch", {"mm.txt": "mm\n"})
        self.github.add_pull("peer/mismatch", sha)
        train = self.make_train()
        outcomes = train.tick()
        self.assertEqual(outcomes["merged"], 0)
        self.assertEqual(outcomes["failed"], 1)
        fails = self.records("merge_fail")
        self.assertEqual(len(fails), 1)
        self.assertEqual(fails[0]["reason"], "landing_tree_mismatch")
        self.assertEqual(fails[0]["stage"], "merge")
        missing = _git(self.bare, "cat-file", "-e", "main:mm.txt",
                       check=False)
        self.assertNotEqual(missing.returncode, 0)


if __name__ == "__main__":
    unittest.main()
