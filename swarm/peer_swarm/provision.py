"""Provision one clean Git worktree per Worker from the pinned scaffold commit.

The upstream task and the scaffold are recorded as two separate SHAs (M0 §4.1): extracting allowed
files into a clean repository creates a different commit, so `scaffoldSha` — not `baseSha` — is what
a Worker's worktree starts from. The Runner never treats a floating branch as the baseline and never
deletes a worktree it did not create: an existing path is adopted only when its HEAD is exactly the
pinned scaffold, otherwise the trial refuses rather than overwriting someone's checkout.

`git` is invoked as an argv list, never through a shell, and every command is read-only except the
two that create a worktree. Nothing here writes to the source repository's refs.

A created worktree is not yet a worktree the runtime can address: Orca scans Git asynchronously, and
a terminal created on `path:<dir>` before that scan catches up is refused with `selector_not_found`
(issue #173). So provisioning ends with a bounded readiness wait that probes the **same selector**
the controller terminal will use, and refuses `peer_worktree_not_ready` rather than returning a
binding the next step cannot address. Orca's own `worktree create` is not a substitute: it branches
from a base ref, while this contract needs a detached worktree at the pinned `scaffoldSha` (M0
§4.1); what is reproduced here is the readiness part of that native path, not a second creation
mode.
"""

import hashlib
import subprocess
import time
from pathlib import Path

from .errors import refuse

# How long the runtime may take to index a worktree this process just created. The measured delay on
# a real host was 40-200 s (issue #173), so a bound short enough to "fail fast" would refuse healthy
# trials; the point of the bound is that it terminates, not that it is short.
DEFAULT_READY_TIMEOUT = 300.0
DEFAULT_READY_POLL = 5.0


def _git(git, *args, cwd=None, runner=None):
    runner = runner or _run
    code, stdout, stderr = runner([git] + list(args), cwd)
    if code != 0:
        refuse("peer_provision_failed", git=args[0], exitCode=code,
               stderr=(stderr or "")[:2000])
    return stdout


def _run(argv, cwd):
    completed = subprocess.run(argv, cwd=cwd, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               check=False)
    return completed.returncode, completed.stdout.decode("utf-8", "replace"), \
        completed.stderr.decode("utf-8", "replace")


class GitProvisioner:
    def __init__(self, repo, working_dir, *, git="git", runner=None, ready=None,
                 ready_timeout=DEFAULT_READY_TIMEOUT, ready_poll=DEFAULT_READY_POLL,
                 clock=None, sleep=None):
        self.repo = Path(repo)
        self.working_dir = Path(working_dir)
        self.git = git
        self._runner = runner
        self.ready = ready
        self.ready_timeout = float(ready_timeout)
        self.ready_poll = float(ready_poll)
        self._clock = clock or time.monotonic
        self._sleep = sleep or time.sleep

    def _call(self, *args, cwd=None):
        return _git(self.git, *args, cwd=cwd, runner=self._runner)

    def verify_baseline(self, base_sha, scaffold_sha):
        if not self.repo.is_dir():
            refuse("peer_provision_failed", reason="repo_missing", repo=str(self.repo))
        top = self._call("rev-parse", "--show-toplevel", cwd=self.repo).strip()
        if Path(top).resolve() != self.repo.resolve():
            refuse("peer_provision_failed", reason="not_a_worktree_root", repo=str(self.repo))
        for name, sha in (("baseSha", base_sha), ("scaffoldSha", scaffold_sha)):
            self._call("cat-file", "-e", sha + "^{commit}", cwd=self.repo)
        return {"repo": str(self.repo), "baseSha": base_sha, "scaffoldSha": scaffold_sha}

    def manifest(self, sha):
        listing = self._call("ls-tree", "-r", "--full-tree", sha, cwd=self.repo)
        count = len([line for line in listing.splitlines() if line.strip()])
        return {"sha256": hashlib.sha256(listing.encode("utf-8")).hexdigest(), "entries": count}

    def provision(self, members, *, scaffold_sha):
        """Create or adopt one detached worktree per member, in plan order.

        Returns the bindings the plan deliberately does not pre-write (M0 §4.1: planned slots are
        logical, actual bindings go to the execution journal).
        """
        if self.ready is None:
            # Fail before creating anything: a provisioner that cannot prove the runtime resolves a
            # selector would return bindings the controller start cannot use, which is issue #173.
            refuse("peer_provision_unavailable", reason="worktree_readiness_probe_required")
        root = self.working_dir / "worktrees"
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        manifest = self.manifest(scaffold_sha)
        bindings = []
        for member in members:
            target = root / member["memberId"]
            if target.exists() or target.is_symlink():
                head = self._call("rev-parse", "HEAD", cwd=target).strip()
                if head != scaffold_sha:
                    refuse("peer_worktree_conflict", memberId=member["memberId"],
                           path=str(target), reason="head_is_not_the_pinned_scaffold",
                           head=head)
                state = "adopted"
            else:
                self._call("worktree", "add", "--detach", str(target), scaffold_sha,
                           cwd=self.repo)
                head = self._call("rev-parse", "HEAD", cwd=target).strip()
                if head != scaffold_sha:
                    refuse("peer_worktree_conflict", memberId=member["memberId"],
                           path=str(target), reason="created_head_mismatch", head=head)
                state = "created"
            dirty = self._call("status", "--porcelain", cwd=target).strip()
            if dirty:
                # Setup hooks may have changed the tree; that difference must be recorded or the
                # "clean scaffold" claim is false.
                refuse("peer_worktree_dirty", memberId=member["memberId"], path=str(target))
            bindings.append({"memberId": member["memberId"], "group": member["group"],
                             "path": str(target), "selector": "path:" + str(target),
                             "head": head, "state": state,
                             "manifestSha256": manifest["sha256"], "readiness": None})
        self._await_ready(bindings)
        return {"worktrees": bindings, "manifest": manifest, "root": str(root)}

    def _await_ready(self, bindings):
        """Wait, bounded, until the runtime resolves every binding's terminal selector.

        One shared deadline covers the whole set: the scan that indexes one worktree indexes the
        others too, so a per-member budget would multiply the wait instead of bounding it. The
        probe is `ready(selector)`, returning `False` for "not indexed yet"; any refusal it raises
        is a real answer (for example `selector_ambiguous`) and is not retried as a timing problem.
        """
        started = self._clock()
        deadline = started + self.ready_timeout
        probes = {row["memberId"]: 0 for row in bindings}
        pending = [row for row in bindings]
        while pending:
            still = []
            for row in pending:
                probes[row["memberId"]] += 1
                if self.ready(row["selector"]):
                    row["readiness"] = {
                        "probes": probes[row["memberId"]],
                        "waitedMs": int(round((self._clock() - started) * 1000.0))}
                    continue
                still.append(row)
            pending = still
            if not pending:
                return
            remaining = deadline - self._clock()
            if remaining <= 0:
                refuse("peer_worktree_not_ready",
                       memberIds=sorted(row["memberId"] for row in pending),
                       selectors=sorted(row["selector"] for row in pending),
                       timeoutSeconds=self.ready_timeout, probes=probes)
            self._sleep(min(self.ready_poll, remaining))
