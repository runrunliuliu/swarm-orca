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
(issue #173). So provisioning ends with a bounded readiness wait that probes the selector the
controller terminal will use, and refuses `peer_worktree_not_ready` rather than returning a binding
the next step cannot address. The wait's budget is enforced around **every** probe, not once per
round: an answer that arrives after the shared deadline is not readiness, and no further member is
probed past it. Orca's own `worktree create` is not a substitute: it branches from a base ref, while
this contract needs a detached worktree at the pinned `scaffoldSha` (M0 §4.1); what is reproduced
here is the readiness part of that native path, not a second creation mode.
"""

import hashlib
import io
import math
import os
import shutil
import subprocess
import tarfile
import time
from pathlib import Path

from coordinator_io import fsync_dir

from . import candidate
from .errors import refuse

# How long the runtime may take to index a worktree this process just created. The measured delay on
# a real host was 40-200 s (issue #173), so a bound short enough to "fail fast" would refuse healthy
# trials; the point of the bound is that it terminates, not that it is short.
DEFAULT_READY_TIMEOUT = 300.0
DEFAULT_READY_POLL = 5.0
# Where the pinned scaffold is materialized for the evaluator, relative to the working directory.
# Provisioning itself does not write it: a trial without an evaluator needs no baseline copy, and
# the evaluator's file/byte bounds are not worktree-provisioning requirements.
BASELINE_DIR = "baseline.v1"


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


def _run_bytes(argv, cwd):
    completed = subprocess.run(argv, cwd=cwd, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               check=False)
    return completed.returncode, completed.stdout, \
        completed.stderr.decode("utf-8", "replace")


def _scaffold_path(name):
    """One tar member's path, reduced to a plain relative POSIX path (or `.` for the root).

    `git archive` emits clean relative names, but the bytes are still an input: a member named
    `../x`, an absolute path or a backslash-separated one is refused by name instead of being
    written outside the copy.
    """
    if not isinstance(name, str) or not name:
        refuse("peer_provision_failed", reason="scaffold_path_invalid", path=repr(name))
    value = name[:-1] if name.endswith("/") else name
    if value in ("", "."):
        return "."
    if value.startswith("/") or "\\" in value or "\x00" in value:
        refuse("peer_provision_failed", reason="scaffold_path_invalid", path=value)
    parts = value.split("/")
    if any(part in ("", ".", "..") for part in parts):
        refuse("peer_provision_failed", reason="scaffold_path_invalid", path=value)
    return "/".join(parts)


def materialize_scaffold(repo, sha, target, *, git="git"):
    """Write the pinned scaffold tree at `sha` into `target` as an ordinary directory.

    Why a copy and not a worktree of a member: the evaluator pins its baseline by reading that
    directory at **registration** and re-reads it on every replay, so the directory must not be the
    Worker's own editable worktree (a Worker that edited it would turn the next replay into
    `evaluator_trial_conflict`). Why `git archive` and not `cp -r`: the copy must be exactly the
    pinned commit — no `.git` link file, no untracked leftovers, no checkout hooks.

    The bound is the evaluator's own baseline bound (`candidate.MAX_FILES`/`MAX_TOTAL_BYTES`), so a
    scaffold that registration would refuse fails here, before any worktree is created.
    """
    archive_argv = [git, "-C", str(repo), "archive", "--format=tar", sha]
    code, raw, stderr = _run_bytes(archive_argv, None)
    if code != 0:
        refuse("peer_provision_failed", git="archive", exitCode=code,
               stderr=(stderr or "")[:2000])
    destination = Path(target)
    staging = destination.parent / (destination.name + ".staging")
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(mode=0o700, parents=True)
    files = total = 0
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
        for member in archive:
            relative = _scaffold_path(member.name)
            if relative == ".":
                continue
            if member.isdir():
                (staging / relative).mkdir(mode=0o700, parents=True, exist_ok=True)
                continue
            if member.issym() or member.islnk():
                refuse("peer_provision_failed", reason="scaffold_symlink", path=relative)
            if not member.isfile():
                refuse("peer_provision_failed", reason="scaffold_special", path=relative)
            if member.size > candidate.MAX_FILE_BYTES:
                refuse("peer_provision_failed", reason="scaffold_file_too_large",
                       path=relative)
            files += 1
            total += member.size
            if files > candidate.MAX_FILES or total > candidate.MAX_TOTAL_BYTES:
                refuse("peer_provision_failed", reason="scaffold_too_large")
            payload = archive.extractfile(member)
            raw_bytes = payload.read() if payload is not None else b""
            if len(raw_bytes) != member.size:
                refuse("peer_provision_failed", reason="scaffold_truncated", path=relative)
            target_file = staging / relative
            target_file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            fd = os.open(target_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                view = memoryview(raw_bytes)
                while view:
                    view = view[os.write(fd, view):]
                os.fsync(fd)
            finally:
                os.close(fd)
    if not files:
        refuse("peer_provision_failed", reason="scaffold_empty", sha=sha)
    shutil.rmtree(destination, ignore_errors=True)
    os.replace(staging, destination)
    fsync_dir(destination.parent)
    manifest = candidate.manifest_of(candidate.tree_files(str(destination)))
    return {"path": str(destination), "files": files, "bytes": total,
            "sha256": candidate.manifest_hash(manifest)}


def _positive_seconds(field, value):
    """A bounded wait needs a finite, positive number.

    `NaN` and `inf` are the dangerous inputs: every comparison against `NaN` is false, so a NaN
    budget would never expire, and `min(poll, NaN)` is not a sleep a caller can reason about. A
    negative or zero budget would make every probe fail before it starts. Both are configuration
    errors, refused by name instead of turning into a silent loop.
    """
    try:
        number = float(value)
    except (TypeError, ValueError):
        refuse("peer_provision_unavailable", field=field, reason="not_a_number",
               value=repr(value)[:100])
    if not math.isfinite(number) or number <= 0:
        refuse("peer_provision_unavailable", field=field,
               reason="must_be_finite_and_positive", value=repr(value)[:100])
    return number


def _refuse_not_ready(rows, probes, timeout):
    refuse("peer_worktree_not_ready",
           memberIds=sorted(row["memberId"] for row in rows),
           selectors=sorted(row["selector"] for row in rows),
           timeoutSeconds=timeout, probes=probes)


class GitProvisioner:
    def __init__(self, repo, working_dir, *, git="git", runner=None, ready=None,
                 ready_timeout=DEFAULT_READY_TIMEOUT, ready_poll=DEFAULT_READY_POLL,
                 clock=None, sleep=None):
        self.repo = Path(repo)
        self.working_dir = Path(working_dir)
        self.git = git
        self._runner = runner
        self.ready = ready
        self.ready_timeout = _positive_seconds("worktreeReadyTimeout", ready_timeout)
        self.ready_poll = _positive_seconds("worktreeReadyPoll", ready_poll)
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
        remaining budget is enforced **per probe**, not once per round: before a probe there must
        be budget left, the probe is handed that remaining budget as `timeout` so a transport call
        cannot outlive it, and a probe that returns after the deadline is discarded even when it
        says "ready". Once the deadline passes, the remaining members are not probed at all.

        The probe is `ready(selector, timeout=remaining)`. It returns a mapping with a non-empty
        `selector` (the identity to address from now on, preferably the runtime's full `id:`) when
        the selector resolves, and a falsy value when it is not indexed yet. A truthy mapping
        without a usable selector is not readiness. Any refusal it raises is a real answer (for
        example `selector_ambiguous`) and is not retried as a timing problem.
        """
        started = self._clock()
        deadline = started + self.ready_timeout
        probes = {row["memberId"]: 0 for row in bindings}
        pending = list(bindings)
        while pending:
            still = []
            for index, row in enumerate(pending):
                remaining = deadline - self._clock()
                if remaining <= 0:
                    # Expired before this probe: do not start it and do not touch later members.
                    _refuse_not_ready(still + pending[index:], probes, self.ready_timeout)
                probes[row["memberId"]] += 1
                identity = self.ready(row["selector"], timeout=remaining)
                if self._clock() > deadline:
                    # The probe outlived the shared budget; a late "ready" is not readiness.
                    _refuse_not_ready(still + pending[index:], probes, self.ready_timeout)
                resolved = identity.get("selector") if isinstance(identity, dict) else None
                if not isinstance(resolved, str) or not resolved:
                    still.append(row)
                else:
                    row["readiness"] = {
                        "probes": probes[row["memberId"]],
                        "waitedMs": int(round((self._clock() - started) * 1000.0)),
                        "requestedSelector": row["selector"],
                        "resolvedSelector": resolved}
                    row["selector"] = resolved
            pending = still
            if not pending:
                return
            remaining = deadline - self._clock()
            if remaining <= 0:
                _refuse_not_ready(pending, probes, self.ready_timeout)
            self._sleep(min(self.ready_poll, remaining))
