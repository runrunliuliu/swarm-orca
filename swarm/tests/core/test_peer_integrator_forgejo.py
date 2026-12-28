"""peer_swarm.integrator Forgejo mode (M3-ext, issue #612).

The git side is real: a `git init --bare` remote plus a working clone, exactly like
test_peer_integrator.py. The Forgejo side is a real local HTTP server implementing the
three API calls the integrator makes (list open pulls, read one pull, merge one pull);
the merge handler performs a real `git merge --no-ff` into `main` on the bare repo, so
rebase -> verify -> API merge -> trailer/parent-scan reconcile all run against real git
objects. The write token is a real 0600 file; the server records the Authorization header
so the test proves the token travelled only there.
"""

import json
import os
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

from peer_swarm import integrator as integrator_module
from peer_swarm import plan as plan_module
from peer_swarm.errors import Refusal
from peer_swarm.forgejo import ForgejoClient, ForgejoError, read_token_file
from peer_swarm.integrator import Integrator, install_pre_receive_hook

TOKEN = "forgejo-write-token-612"
REPOSITORY = "owner/repo"
VERIFY_OK = ["python3", "-c",
             "import pathlib,sys;sys.exit(1 if pathlib.Path('VERIFY_FAIL').exists() else 0)"]


def _git(repo, *args, check=True):
    result = subprocess.run(["git", "-C", str(repo), *args],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if check and result.returncode != 0:
        raise AssertionError("git %s failed: %s" % (args[0],
                             result.stderr.decode("utf-8", "replace")))
    return result


def _sha(repo, rev="HEAD"):
    return _git(repo, "rev-parse", rev).stdout.decode().strip()


class ApiError(Exception):
    def __init__(self, status, detail=""):
        super().__init__(detail or str(status))
        self.status = status
        self.detail = detail


class FakeForgejo:
    """In-memory Forgejo: PR table plus a merge hook that mutates the real bare repo."""

    def __init__(self, work):
        self.work = work
        self.pulls = {}
        self.next_index = 1
        self.authorizations = []
        self.merge_messages = []
        self.fail_merge_status = None

    def add_pull(self, branch, sha, *, title="peer work", base="main",
                 repo=REPOSITORY):
        index = self.next_index
        self.next_index += 1
        self.pulls[index] = {
            "index": index, "title": title, "state": "open", "merged": False,
            "head": {"ref": branch, "sha": sha,
                     "repo": {"full_name": repo} if repo else None},
            "base": {"ref": base}}
        return self.pulls[index]

    def open_pulls(self):
        return [p for p in self.pulls.values() if p["state"] == "open"]

    def merge(self, index, head_sha, message):
        pull = self.pulls.get(index)
        if pull is None:
            raise ApiError(404, "pull not found")
        if self.fail_merge_status is not None:
            raise ApiError(self.fail_merge_status, "injected failure")
        if pull["state"] != "open":
            raise ApiError(405, "pull request is not open")
        if pull["head"]["sha"] != head_sha:
            raise ApiError(409, "head commit changed")
        # The server-side merge a protected Forgejo performs: a real merge commit on
        # main whose message is the one the API caller supplied.
        _git(self.work, "fetch", "-q", "origin")
        _git(self.work, "checkout", "-q", "--detach", "origin/main")
        _git(self.work, "-c", "user.email=forgejo@example.invalid",
             "-c", "user.name=forgejo",
             "merge", "--no-ff", "-q", "-m", message, head_sha)
        _git(self.work, "push", "-q", "origin", "HEAD:refs/heads/main")
        pull["state"] = "closed"
        pull["merged"] = True
        self.merge_messages.append(message)


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def app(self):
        return self.server.app  # type: ignore[attr-defined]

    def _reply(self, status, payload=None):
        body = b"" if payload is None else json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _authorized(self):
        header = self.headers.get("Authorization", "")
        self.app.authorizations.append(header)
        return header == "token " + TOKEN

    def do_GET(self):  # noqa: N802 - http.server naming
        if not self._authorized():
            return self._reply(401, {"message": "unauthorized"})
        parts = urlparse(self.path)
        prefix = "/api/v1/repos/%s" % REPOSITORY
        if parts.path == prefix + "/pulls":
            query = parse_qs(parts.query)
            state = (query.get("state") or ["open"])[0]
            if state != "open":
                return self._reply(200, list(self.app.pulls.values()))
            return self._reply(200, self.app.open_pulls())
        if parts.path.startswith(prefix + "/pulls/"):
            try:
                index = int(parts.path.rsplit("/", 1)[1])
            except ValueError:
                return self._reply(404, {"message": "not found"})
            pull = self.app.pulls.get(index)
            return self._reply(200, pull) if pull else self._reply(404, {"message": "not found"})
        return self._reply(404, {"message": "not found"})

    def do_POST(self):  # noqa: N802 - http.server naming
        if not self._authorized():
            return self._reply(401, {"message": "unauthorized"})
        parts = urlparse(self.path)
        prefix = "/api/v1/repos/%s/pulls/" % REPOSITORY
        if not parts.path.startswith(prefix) or not parts.path.endswith("/merge"):
            return self._reply(404, {"message": "not found"})
        try:
            index = int(parts.path[len(prefix):-len("/merge")])
        except ValueError:
            return self._reply(404, {"message": "not found"})
        length = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return self._reply(400, {"message": "bad json"})
        try:
            self.app.merge(index, body.get("head_commit_id"),
                           body.get("merge_message_field") or "")
        except ApiError as error:
            return self._reply(error.status, {"message": error.detail})
        return self._reply(200, {})

    def log_message(self, *args):  # keep the test log quiet
        pass


class ForgejoIntegratorCase(unittest.TestCase):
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
        _git(self.work, "add", "-A")
        _git(self.work, "commit", "-qm", "base")
        _git(self.work, "remote", "add", "origin", str(self.bare))
        _git(self.work, "push", "-q", "origin", "main")
        _git(self.bare, "symbolic-ref", "HEAD", "refs/heads/main")
        install_pre_receive_hook(self.bare, main_branch="main")
        # The mock Forgejo API on a real socket.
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
        # The write token file: owner-only, like the pinned policy requires.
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
            "forgejo": {"apiUrl": self.api_url, "repository": REPOSITORY}}}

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

    def make_integrator(self, *, run_ids=None, bearer=None):
        return Integrator(self.state, self.plan, None, run_ids or [],
                          forgejo_bearer_file=bearer or str(self.bearer))

    def journal(self, integrator):
        return [json.loads(line) for line in
                (self.state / "integrator.jsonl").read_text().splitlines()
                if line.strip()]

    def test_open_prs_merge_through_api_and_never_repeat(self):
        sha_a = self.make_branch("peer/a", {"file_a.txt": "alpha\n"})
        sha_b = self.make_branch("peer/b", {"file_b.txt": "beta\n"})
        # PRs that must never become candidates: wrong base, wrong prefix, fork head,
        # malformed head sha, and a duplicate sha already covered below.
        self.forgejo.add_pull("peer/a", sha_a, title="pr a")
        pull_b = self.forgejo.add_pull("peer/b", sha_b, title="pr b")
        self.forgejo.add_pull("peer/c", "0" * 40, base="release")
        self.forgejo.add_pull("feature/x", sha_a)
        self.forgejo.add_pull("peer/fork", sha_b, repo="other/repo")
        integrator = self.make_integrator()
        outcomes = integrator.tick()
        self.assertEqual(outcomes["enqueued"], 2)
        self.assertEqual(outcomes["merged"], 2)
        self.assertEqual(outcomes["failed"], 0)
        records = self.journal(integrator)
        enqueued = [r for r in records if r["type"] == "patch_summary_enqueued"]
        self.assertEqual(len(enqueued), 2)
        self.assertTrue(all(r["via"] == "forgejo_pr" for r in enqueued))
        self.assertEqual({r["prIndex"] for r in enqueued},
                         {pull_b["index"] - 1, pull_b["index"]})
        merges = [r for r in records if r["type"] == "merge_ok"]
        self.assertEqual(len(merges), 2)
        for record in merges:
            self.assertEqual(record["via"], "forgejo_merge")
            self.assertFalse(record["alreadyMerged"])
            self.assertTrue(_GIT_SHA.match(record["newMainSha"]))
        # Both changes landed on main through real merge commits.
        self.assertEqual(_git(self.bare, "show", "main:file_a.txt").stdout,
                         b"alpha\n")
        self.assertEqual(_git(self.bare, "show", "main:file_b.txt").stdout,
                         b"beta\n")
        # The merge commit messages carry the trailer the reconcile scan reads.
        log = _git(self.bare, "log", "--min-parents=2", "--format=%B", "main") \
            .stdout.decode()
        self.assertEqual(log.count("Peer-Source-Sha:"), 2)
        # The token travelled only in the Authorization header — never the journal,
        # the status file, or a merge message.
        self.assertTrue(self.forgejo.authorizations)
        self.assertTrue(all(a == "token " + TOKEN
                            for a in self.forgejo.authorizations))
        journal_text = (self.state / "integrator.jsonl").read_text()
        self.assertNotIn(TOKEN, journal_text)
        self.assertNotIn(TOKEN, json.dumps(self.forgejo.merge_messages))
        status_text = (self.state / "integration-status.json").read_text()
        self.assertNotIn(TOKEN, status_text)
        # A second tick is a no-op: closed PRs are not re-polled into candidates.
        again = integrator.tick()
        self.assertEqual(again["enqueued"], 0)
        self.assertEqual(again["merged"], 0)
        self.assertEqual(len([r for r in self.journal(integrator)
                              if r["type"] == "merge_ok"]), 2)

    def test_merged_pr_recovers_via_pr_state_without_trailer(self):
        # Crash window: the API merge already landed (merge commit message carries NO
        # trailer, as if Forgejo composed its own), the journal holds only the enqueue,
        # and the PR is closed. Reconcile must still write exactly one merge_ok, via
        # the PR-state + merge-parent scan, and never merge again.
        sha = self.make_branch("peer/crash", {"file_crash.txt": "crash\n"})
        pull = self.forgejo.add_pull("peer/crash", sha)
        integrator = self.make_integrator()
        integrator.journal.append({
            "type": "patch_summary_enqueued", "postId": "forgejo:pr:%d:%s"
            % (pull["index"], sha), "runId": "forgejo", "seq": pull["index"],
            "via": "forgejo_pr", "prIndex": pull["index"],
            "sourceBranch": "peer/crash", "sourceSha": sha,
            "authorDispatchId": None, "title": pull["title"]})
        # The "crashed" merge, performed out-of-band with a trailer-free message.
        _git(self.work, "fetch", "-q", "origin")
        _git(self.work, "checkout", "-q", "--detach", "origin/main")
        _git(self.work, "-c", "user.email=forgejo@example.invalid",
             "-c", "user.name=forgejo",
             "merge", "--no-ff", "-q", "-m", "manual merge", sha)
        _git(self.work, "push", "-q", "origin", "HEAD:refs/heads/main")
        pull["state"] = "closed"
        pull["merged"] = True
        outcomes = integrator.tick()
        self.assertEqual(outcomes["reconciled"], 1)
        self.assertEqual(outcomes["merged"], 0)
        merges = [r for r in self.journal(integrator) if r["type"] == "merge_ok"]
        self.assertEqual(len(merges), 1)
        record = merges[0]
        self.assertEqual(record["via"], "forgejo_pr_state")
        self.assertTrue(record["reconciled"])
        self.assertEqual(record["sourceSha"], sha)
        self.assertEqual(record["newMainSha"], _sha(self.bare, "main"))
        # The merge commit is the one whose second parent is the source sha.
        parents = _git(self.bare, "log", "-1", "--format=%P", "main") \
            .stdout.decode().split()
        self.assertIn(sha, parents)

    def test_rejected_merge_journals_fail_not_retry_loop(self):
        sha = self.make_branch("peer/rej", {"file_rej.txt": "rej\n"})
        self.forgejo.add_pull("peer/rej", sha)
        self.forgejo.fail_merge_status = 500
        integrator = self.make_integrator()
        outcomes = integrator.tick()
        self.assertEqual(outcomes["merged"], 0)
        self.assertEqual(outcomes["failed"], 1)
        fails = [r for r in self.journal(integrator) if r["type"] == "merge_fail"]
        self.assertEqual(len(fails), 1)
        self.assertEqual(fails[0]["stage"], "merge")
        self.assertEqual(fails[0]["reason"], "forgejo_merge_rejected")
        # Terminal: the next tick does not retry the same candidate.
        again = integrator.tick()
        self.assertEqual(again["failed"], 0)
        self.assertEqual(again["merged"], 0)

    def test_poll_failure_is_a_gap_not_a_crash(self):
        sha = self.make_branch("peer/gap", {"file_gap.txt": "gap\n"})
        self.forgejo.add_pull("peer/gap", sha)
        real_list = self.forgejo.open_pulls

        def broken():
            raise ApiError(503, "forgejo down")

        self.forgejo.open_pulls = broken  # type: ignore[method-assign]
        integrator = self.make_integrator()
        outcomes = integrator.tick()
        self.assertTrue(any(g["code"] == "forgejo_poll_failed"
                            for g in outcomes["gaps"]))
        self.assertEqual(outcomes["enqueued"], 0)
        # Recovery: the next healthy poll discovers and merges normally.
        self.forgejo.open_pulls = real_list  # type: ignore[method-assign]
        outcomes = integrator.tick()
        self.assertEqual(outcomes["enqueued"], 1)
        self.assertEqual(outcomes["merged"], 1)

    def test_bearer_file_and_forgejo_section_are_required(self):
        # Forgejo configured but no bearer file path: refused at construction.
        with self.assertRaises(Refusal) as caught:
            Integrator(self.state, self.plan, None, [])
        self.assertEqual(caught.exception.details.get("field"), "forgejo.bearerFile")
        # A bearer file without a forgejo section is a config error, not ignored.
        plain = {"integration": dict(self.plan["integration"])}
        plain["integration"].pop("forgejo")
        with self.assertRaises(Refusal):
            Integrator(self.state / "s2", plain, None, ["run_1"],
                       forgejo_bearer_file=str(self.bearer))
        # Group/world-readable bearer files are refused like the control-plane bearer.
        os.chmod(self.bearer, 0o644)
        with self.assertRaises(Refusal) as caught:
            self.make_integrator()
        self.assertEqual(caught.exception.details.get("reason"),
                         "bearer_must_not_be_group_or_world_readable")
        os.chmod(self.bearer, 0o600)
        # read_token_file returns the token for the Authorization header only.
        self.assertEqual(read_token_file(str(self.bearer)), TOKEN)

    def test_forgejo_client_request_shape(self):
        client = ForgejoClient(self.api_url, REPOSITORY, TOKEN, timeout=5)
        pulls = client.list_open_pulls()
        self.assertIsInstance(pulls, list)
        with self.assertRaises(ForgejoError) as caught:
            ForgejoClient(self.api_url, REPOSITORY, "wrong-token",
                          timeout=5).list_open_pulls()
        self.assertEqual(caught.exception.status, 401)

    def test_plan_validation_accepts_and_rejects_forgejo(self):
        document = self._v2_plan_document()
        plan_module.validate(document)
        bad_url = self._v2_plan_document()
        bad_url["integration"]["forgejo"]["apiUrl"] = "git://example.invalid/repo"
        with self.assertRaises(Refusal):
            plan_module.validate(bad_url)
        bad_repo = self._v2_plan_document()
        bad_repo["integration"]["forgejo"]["repository"] = "no-slash"
        with self.assertRaises(Refusal):
            plan_module.validate(bad_repo)
        unknown = self._v2_plan_document()
        unknown["integration"]["forgejo"]["token"] = "x"
        with self.assertRaises(Refusal):
            plan_module.validate(unknown)

    def _v2_plan_document(self):
        prompt = "Optimise the kernel."
        return {
            "schemaVersion": 2,
            "trialId": "trial-forgejo",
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
                "forgejo": {"apiUrl": self.api_url, "repository": REPOSITORY}},
        }


_GIT_SHA = integrator_module._GIT_SHA


if __name__ == "__main__":
    unittest.main()
