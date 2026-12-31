"""Deterministic merge gate for Peer Swarm (peer-long-horizon §4.2, issue #608).

The integrator is the only writer of the shared `main` branch. It is not an LLM and it never
calls a Board write verb: candidates arrive as `patch_summary` posts discovered through the
read-only `board-inspect` channel, are validated consumer-side, rebased onto `origin/<main>`
in an isolated worktree under the trial state directory, verified by the plan's explicit
`verifyCommand` argv inside `runner.py`'s sanitized subprocess, and pushed with a plain
non-force refspec — the remote's own fast-forward check is the compare-and-swap.

Every decision is journaled to the append-only `<stateDir>/integrator.jsonl` and the pending
queue is *derived* from that journal on every tick, so a crash between `git push` and the
journal write is reconciled on restart: rebased commits carry a deterministic
`Peer-Source-Sha: <head_sha>` trailer, and the first tick after a restart scans the recent
`origin/<main>` history for that trailer and writes the missing `merge_ok` itself. A second
crash cannot duplicate a merge because the trailer scan runs before any candidate is touched.

What this module deliberately does not do (Wave 3 M1b wires it into the Scheduler): it does
not host itself and does not drain generations. With `integration.forgejo` configured (M3-ext,
issue #612) candidates also arrive as open pull requests polled through the Forgejo API and are
merged server-side under branch protection; the write token reaches this process only as a
bearer *file* path (`forgejo_bearer_file`), never an environment variable. The local bare-repo
`pre-receive` fixture below is the only remote protection this layer ships for non-Forgejo
remotes, and it is an anti-footgun guard for same-UID accidents — not a kernel isolation
boundary.
"""

import os
import re
import stat
import subprocess
from pathlib import Path

from coordinator_io import LockBusy, directory_lock, fsync_dir, now, replace_json

from . import runner
from .board_client import board_client_for
from .errors import refuse
from .forgejo import ForgejoClient, ForgejoError, read_token_file
from .journal import AppendLog

INTEGRATOR_JOURNAL = "integrator.jsonl"
STATUS_FILE = "integration-status.json"
WORKTREE_DIR = "integrator-worktree"
SANDBOX_DIR = "verify-sandbox"
TRAILER_KEY = "Peer-Source-Sha"

DEFAULT_PAGE_LIMIT = 200
DEFAULT_MAX_PAGES = 8
TRAILER_SCAN_COMMITS = 512
VERIFY_OUTPUT_BYTES = 4 << 20
VERIFY_THREADS = 4
_GIT_SHA = re.compile(r"^[0-9a-f]{40}$")
# §4.2.1: evidence must not contain these placeholder words; the documented rule is
# case-insensitive *containment*, so `TODO_pending` is rejected just like `todo`.
_PLACEHOLDER_TOKENS = ("tbd", "pending", "unverified", "todo")
_KEY_VALUE = re.compile(r"^([A-Za-z_][A-Za-z0-9_-]{0,63})=(.*)$")
# A git trailer line is `Key: value` (or `Key = value`); the block is the message's last
# paragraph made only of such lines.
_TRAILER_LINE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]*\s*[:=]\s*\S")
_TRAILER_VALUE = re.compile(r"^%s\s*[:=]\s*(.*)$" % re.escape(TRAILER_KEY), re.IGNORECASE)

# Terminal journal types: a postId holding one of these never re-enters the queue.
# `merge_ok` is written for real merges *and* for trailer-scan reconciliations.
TERMINAL_TYPES = frozenset({
    "merge_ok", "merge_conflict", "merge_fail", "merge_cancelled",
    "rejected_missing_evidence", "rejected_invalid_patch_summary",
    "rejected_queue_full", "rejected_scope_violation",
})
ENQUEUED_TYPE = "patch_summary_enqueued"
SKIPPED_TYPE = "patch_summary_skipped"


# ---------------------------------------------------------------------------
# patch_summary body contract (consumer-side deterministic validation)
#
# The body's first paragraph is `key=value` lines (§4.3.1). `branch`/`head_sha`/`evidence`
# are mandatory; evidence must be present and free of placeholder words. This is the
# integrator's own minimal parse — the richer board_protocol vocabulary is M2's module and
# deliberately not imported here (zero file overlap between the parallel slices).


def parse_patch_summary(body):
    """Return `(fields, problems)`; `fields` only carries well-formed `key=value` pairs."""
    fields, problems = {}, []
    if not isinstance(body, str) or not body.strip():
        return fields, ["body_empty"]
    for line in body.splitlines():
        line = line.strip()
        if not line:
            break  # first paragraph only
        match = _KEY_VALUE.match(line)
        if not match:
            problems.append("malformed_line")
            continue
        fields[match.group(1)] = match.group(2).strip()
    return fields, sorted(set(problems))


def validate_candidate(fields, *, branch_prefix, git="git"):
    """Validate one parsed `patch_summary`; returns `(source, reason)`.

    `source` is `{"branch": <short name>, "ref": refs/heads/<name>, "sha": <head_sha>}`.
    The branch must live under the plan's `branchPrefix` and name a full `refs/heads/` ref
    (a bare name is normalized; anything else is refused), and pass `git check-ref-format`
    so a forged ref cannot smuggle options or traversal into `git fetch`.
    """
    branch = fields.get("branch")
    sha = fields.get("head_sha")
    evidence = fields.get("evidence")
    if (not evidence
            or any(token in evidence.lower() for token in _PLACEHOLDER_TOKENS)):
        return None, "missing_evidence"
    if not isinstance(sha, str) or not _GIT_SHA.match(sha):
        return None, "invalid_head_sha"
    if not isinstance(branch, str) or not branch:
        return None, "invalid_branch"
    name = branch[len("refs/heads/"):] if branch.startswith("refs/heads/") else branch
    if (not name or name.startswith("/") or name.endswith("/") or ".." in name
            or any(ch in name for ch in (" ", "\t", "\n", "\r", "\x00", "~", "^", ":",
                                         "?", "*", "[", "\\", "@{"))
            or name == "@"):
        return None, "invalid_branch"
    if branch_prefix and not name.startswith(branch_prefix):
        return None, "branch_prefix_mismatch"
    ref = "refs/heads/" + name
    completed = subprocess.run([git, "check-ref-format", ref], stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if completed.returncode != 0:
        return None, "invalid_branch"
    return {"branch": name, "ref": ref, "sha": sha}, None


# ---------------------------------------------------------------------------
# git plumbing helpers (explicit argv, no shell anywhere)


def _git_env():
    """Ambient env minus `GIT_*`: a caller's GIT_DIR/GIT_WORK_TREE must not redirect us."""
    return {key: value for key, value in os.environ.items()
            if not key.startswith("GIT_")}


def _git(worktree, *args):
    return subprocess.run(["git", "-C", str(worktree), *args], env=_git_env(),
                          stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)


def _git_out(worktree, *args):
    completed = _git(worktree, *args)
    if completed.returncode != 0:
        raise RuntimeError("git %s failed: %s" % (args[0],
                             completed.stderr.decode("utf-8", "replace").strip()[:400]))
    return completed.stdout.decode("utf-8", "replace")


def _trailer_block(message):
    """The message's trailing paragraph when it consists only of trailer-shaped lines."""
    lines = message.rstrip("\n").split("\n")
    block = []
    for line in reversed(lines):
        if not line.strip():
            if block:
                break
            continue
        if not _TRAILER_LINE.match(line.strip()):
            break
        block.append(line)
    block.reverse()
    return block


def _trailer_value(message):
    """Last `Peer-Source-Sha` value inside the trailing trailer block, or None."""
    found = None
    for line in _trailer_block(message):
        match = _TRAILER_VALUE.match(line.strip())
        if match:
            found = match.group(1).strip()
    return found


def _strip_source_trailers(message):
    """Drop every `Peer-Source-Sha:` line so a candidate cannot forge the reconcile key."""
    pattern = re.compile(r"^%s\s*:" % re.escape(TRAILER_KEY), re.IGNORECASE)
    return "\n".join(line for line in message.splitlines()
                     if not pattern.match(line.strip()))


def _commit_identity(worktree, sha):
    """`%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct` of one commit, as GIT_* env for commit-tree."""
    text = _git_out(worktree, "log", "-1",
                    "--format=%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct", sha)
    parts = text.rstrip("\n").split("\x1f")
    if len(parts) != 6:
        raise RuntimeError("unparsable commit identity for " + sha)
    an, ae, at, cn, ce, ct = parts
    return {
        "GIT_AUTHOR_NAME": an, "GIT_AUTHOR_EMAIL": ae,
        "GIT_AUTHOR_DATE": "@%s +0000" % at,
        "GIT_COMMITTER_NAME": cn, "GIT_COMMITTER_EMAIL": ce,
        "GIT_COMMITTER_DATE": "@%s +0000" % ct,
    }


def _add_trailer(message, sha):
    """Return `message` with `Peer-Source-Sha: <sha>` in its final trailer paragraph.

    Deliberately not `git interpret-trailers`: that tool places the trailer *before* a
    `---` divider and its trailing notes, which would put the recovery key outside the
    trailer block the reconcile scan reads. Instead the trailer is merged into the
    existing trailing trailer paragraph when there is one, or started as a new final
    paragraph otherwise — so it always round-trips through `_trailer_value` no matter
    what the candidate's message contains. Every pre-existing `Peer-Source-Sha` line is
    stripped first, so the trailer always names the *post's* declared `head_sha`, never
    text the candidate controls.
    """
    cleaned = _strip_source_trailers(message)
    trailer = "%s: %s" % (TRAILER_KEY, sha)
    lines = cleaned.rstrip("\n").split("\n")
    # Locate the trailing run of trailer-shaped lines.
    idx = len(lines)
    while idx > 0 and lines[idx - 1].strip() \
            and _TRAILER_LINE.match(lines[idx - 1].strip()):
        idx -= 1
    # The trailing run is a real trailer block only when it is a whole final
    # paragraph: at least one trailer line, preceded by a blank line or message start.
    is_block = idx < len(lines) and (idx == 0 or not lines[idx - 1].strip())
    if is_block:
        lines.append(trailer)
        return "\n".join(lines) + "\n"
    while lines and not lines[-1].strip():
        lines.pop()
    lines += ["", trailer] if lines else [trailer]
    return "\n".join(lines) + "\n"


def _rewrite_with_trailer(worktree, *, base, sha):
    """Replay `base..HEAD` through `git commit-tree`, stamping every commit's trailer.

    Returns the new tip. Author/committer name, email and date are preserved verbatim from
    each original commit; only the trailer block changes. Any `Peer-Source-Sha` the Worker
    wrote itself is stripped first, so the trailer always names the *post's* declared
    `head_sha`, never text the candidate controls.
    """
    listing = _git_out(worktree, "rev-list", "--reverse", "%s..HEAD" % base).split()
    if not listing:
        return _git_out(worktree, "rev-parse", "HEAD").strip()
    parent = _git_out(worktree, "rev-parse", base).strip()
    tip = parent
    for commit in listing:
        tree = _git_out(worktree, "rev-parse", commit + "^{tree}").strip()
        message = _add_trailer(_git_out(worktree, "log", "-1", "--format=%B", commit),
                               sha)
        env = {key: value for key, value in os.environ.items()
               if not key.startswith("GIT_")}
        env.update(_commit_identity(worktree, commit))
        completed = subprocess.run(
            ["git", "-C", str(worktree), "commit-tree", tree, "-p", parent],
            env=env, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, check=False,
            input=message.encode("utf-8"))
        if completed.returncode != 0:
            raise RuntimeError("commit-tree failed: " +
                               completed.stderr.decode("utf-8", "replace").strip()[:300])
        parent = completed.stdout.decode("utf-8", "replace").strip()
        tip = parent
    _git_out(worktree, "reset", "--hard", tip)
    return tip


def _scan_main_trailers(worktree, ref, *, merges_only=False):
    """`{source_sha: newest_commit_sha}` over recent `ref` history.

    `git log` walks newest-first, so the first commit carrying a given trailer is the newest
    merge of that source — the `newMainSha` a recovered `merge_ok` reports. `merges_only`
    restricts the scan to merge commits: on a Forgejo remote the PR's own commits keep their
    (candidate-controlled) messages, so only the integrator-authored merge commit is trusted
    to carry the trailer.
    """
    args = ["log"]
    if merges_only:
        args.append("--min-parents=2")
    args += ["-n", str(TRAILER_SCAN_COMMITS), "--format=%H%x1f%B%x1e", ref]
    text = _git_out(worktree, *args)
    found = {}
    for record in text.split("\x1e"):
        record = record.strip("\n")
        if not record:
            continue
        head, _, body = record.partition("\x1f")
        value = _trailer_value(body)
        commit = head.strip()
        # Commit messages are candidate-controlled bytes: a forged record separator or
        # separator-looking text inside %B must never produce a mapping. Only a real
        # 40-hex commit id is kept; `_reconcile` re-verifies the trailer on that commit
        # before writing merge_ok.
        if value and _GIT_SHA.match(value) and _GIT_SHA.match(commit) \
                and value not in found:
            found[value] = commit
    return found


def _commit_source_sha(worktree, commit):
    """The `Peer-Source-Sha` trailer on `commit`'s own message, re-read independently.

    Raises RuntimeError when the commit cannot be read: an unverifiable trailer is an
    unresolved recovery state, not a negative answer.
    """
    body = _git_out(worktree, "log", "-1", "--format=%B", commit)
    value = _trailer_value(body)
    return value if value and _GIT_SHA.match(value) else None


def _find_merge_commit(worktree, ref, source_sha):
    """Newest merge commit on `ref` that has `source_sha` as a parent, or None.

    A Forgejo merge-style merge makes the PR head a direct second parent of the merge
    commit, so this resolves `newMainSha` even when the merge-commit message did not carry
    the `Peer-Source-Sha` trailer verbatim.
    """
    text = _git_out(worktree, "log", "--min-parents=2", "-n", str(TRAILER_SCAN_COMMITS),
                    "--format=%H%x1f%P", ref)
    for line in text.splitlines():
        head, _, parents = line.partition("\x1f")
        if source_sha in parents.split():
            commit = head.strip()
            if _GIT_SHA.match(commit):
                return commit
    return None


def _pull_request_merged(pull):
    """True only when the API says the PR merged; a plain close is not merge evidence."""
    return isinstance(pull, dict) and pull.get("merged") is True


# ---------------------------------------------------------------------------
# the integrator


class Integrator:
    """One deterministic merge gate bound to a trial state directory.

    `native` is any object with `board_inspect(run, *, cursor, limit, tag, post)` —
    `NativeClient.board_inspect` in production, a fake in tests — or an already-built
    `BoardClient` (multi-host C0, `board.backend` selects the backend). `run_ids` names
    the Runs whose Boards may carry `patch_summary` posts. `usage_snapshot` is an
    optional callable returning the cumulative usage dict recorded verbatim into each
    `merge_ok`; when absent or returning a non-dict the snapshot is the explicit
    unknown shape, never a zero.
    """

    def __init__(self, state_dir, plan, native, run_ids, *, git="git",
                 usage_snapshot=None, clock=None, verify_threads=VERIFY_THREADS,
                 verify_output_bytes=VERIFY_OUTPUT_BYTES,
                 forgejo_client=None, forgejo_bearer_file=None):
        integration = (plan or {}).get("integration") or {}
        if integration.get("enabled") is not True:
            refuse("peer_integration_disabled", reason="plan_integration_not_enabled")
        for field in ("remoteUrl", "mainBranch", "verifyCommand"):
            if field not in integration:
                refuse("peer_integration_invalid", field=field, reason="missing_field")
        if (not isinstance(integration["verifyCommand"], list)
                or not integration["verifyCommand"]
                or any(not isinstance(arg, str) or not arg
                       for arg in integration["verifyCommand"])):
            refuse("peer_integration_invalid", field="verifyCommand",
                   reason="argv_required")
        # runner.run() indexes these keys unconditionally; a plan missing them must fail
        # here at construction, not mid-tick inside a candidate's verify stage.
        limits = integration.get("verifyLimits")
        for key in ("cpuSeconds", "memoryBytes"):
            value = (limits or {}).get(key) if isinstance(limits, dict) else None
            if (not isinstance(value, (int, float)) or isinstance(value, bool)
                    or value <= 0):
                refuse("peer_integration_invalid", field="verifyLimits." + key,
                       reason="positive_number_required")
        timeout_ms = integration.get("verifyTimeoutMs")
        if (not isinstance(timeout_ms, (int, float)) or isinstance(timeout_ms, bool)
                or timeout_ms <= 0):
            refuse("peer_integration_invalid", field="verifyTimeoutMs",
                   reason="positive_number_required")
        self.state_dir = _open_state_dir(state_dir)
        self.integration = dict(integration)
        self.native = native
        # The plan selects the Board backend fail-closed: `remote_http` refuses here rather
        # than merging against the local SQLite Board under a remote plan's name.
        self.board = board_client_for(plan, native)
        self.run_ids = [run_ids] if isinstance(run_ids, str) else list(run_ids or [])
        self.forgejo = integration.get("forgejo")
        self._forgejo_api = None
        if self.forgejo is not None:
            # The write token arrives as a file path from the pinned scheduler policy
            # (`integrator.forgejo.bearerFile` -> `--forgejo-bearer-file`); the file itself
            # is validated here and its content only ever reaches the Authorization header.
            if forgejo_bearer_file is None:
                refuse("peer_integration_invalid", field="forgejo.bearerFile",
                       reason="missing_field")
            token = read_token_file(forgejo_bearer_file)
            self._forgejo_api = forgejo_client or ForgejoClient(
                self.forgejo["apiUrl"], self.forgejo["repository"], token)
        elif forgejo_bearer_file is not None or forgejo_client is not None:
            refuse("peer_integration_invalid", field="forgejo",
                   reason="bearer_file_without_forgejo")
        if not self.run_ids and self.forgejo is None:
            refuse("peer_integration_invalid", field="run_ids", reason="empty")
        self.git = git
        self._usage_snapshot = usage_snapshot
        self._clock = clock or now
        self.verify_threads = verify_threads
        self.verify_output_bytes = verify_output_bytes
        self.journal = AppendLog(self.state_dir / INTEGRATOR_JOURNAL)
        self.worktree = self.state_dir / WORKTREE_DIR
        self.sandbox_home = self.state_dir / SANDBOX_DIR / "home"
        self.sandbox_tmp = self.state_dir / SANDBOX_DIR / "tmp"

    # -- state ---------------------------------------------------------------------

    def _queue(self):
        """Rebuild `(live_pending, done_post_ids, merged_shas)` from the journal.

        `live_pending` is `patch_summary_enqueued` records with no terminal record for the
        same `postId` and whose `sourceSha` no `merge_ok` has retired. `merged_shas` is fed
        by `merge_ok` *only*: a `merge_conflict`/`merge_fail`/`rejected_*` record retires
        its own postId but never the sha globally, so a later valid post for the same sha
        can re-enter the queue, and a `rejected_queue_full` can never silently cancel a
        still-pending candidate that happens to share the sha.
        """
        pending, done_posts, merged = {}, set(), set()
        for record in self.journal.read():
            kind = record.get("type")
            post_id = record.get("postId")
            sha = record.get("sourceSha")
            if kind == ENQUEUED_TYPE:
                if isinstance(post_id, str) and isinstance(sha, str):
                    pending[post_id] = record
            elif kind in TERMINAL_TYPES:
                if isinstance(post_id, str):
                    done_posts.add(post_id)
                if kind == "merge_ok" and isinstance(sha, str):
                    merged.add(sha)
        live = [rec for pid, rec in pending.items()
                if pid not in done_posts and rec.get("sourceSha") not in merged]
        live.sort(key=lambda rec: (str(rec.get("runId")), int(rec.get("seq") or 0),
                                   str(rec.get("postId"))))
        return live, done_posts, merged

    def _append(self, kind, **fields):
        record = {"type": kind}
        record.update(fields)
        return self.journal.append(record)

    def _journaled_post_ids(self):
        return {r.get("postId") for r in self.journal.read()
                if isinstance(r.get("postId"), str)}

    def _cursor_for(self, run_id):
        """Highest board seq already journaled for `run_id`; the next page starts after it."""
        high = 0
        for record in self.journal.read():
            if record.get("runId") == run_id and isinstance(record.get("seq"), int):
                high = max(high, record["seq"])
        return high

    # -- discovery -------------------------------------------------------------------

    def _discover(self, outcomes):
        """Page the candidate channel; journal exactly one record per candidate.

        Forgejo remotes (M3-ext) discover through open-PR polling instead of `board-inspect`:
        the PR *is* the delivery, its head sha the candidate, and the merge itself is the
        server-side branch-protection merge — there is no second discovery track.
        """
        if self.forgejo is not None:
            return self._discover_forgejo(outcomes)
        journaled = self._journaled_post_ids()
        for run_id in self.run_ids:
            cursor = self._cursor_for(run_id)
            for _ in range(DEFAULT_MAX_PAGES):
                try:
                    page = self.board.list(
                        run_id, tag="patch_summary", cursor=cursor,
                        limit=DEFAULT_PAGE_LIMIT)
                except Exception as error:  # noqa: BLE001 - a board read gap stalls, never kills
                    outcomes["gaps"].append({"code": "board_inspect_failed",
                                             "runId": run_id,
                                             "detail": str(error)[:300]})
                    break
                posts = (page or {}).get("posts") or []
                if not posts:
                    break
                for meta in posts:
                    post_id = meta.get("postId")
                    seq = meta.get("seq")
                    if not isinstance(post_id, str) or not isinstance(seq, int):
                        # A malformed metadata row still advances the cursor so it cannot
                        # wedge the page loop; it is journaled as a rejection, not enqueued.
                        if isinstance(seq, int):
                            self._append("rejected_invalid_patch_summary",
                                         reason="malformed_metadata",
                                         runId=run_id, seq=seq,
                                         postId=post_id if isinstance(post_id, str) else None)
                            if isinstance(post_id, str):
                                journaled.add(post_id)
                        continue
                    cursor = max(cursor, seq)
                    if post_id in journaled:
                        continue
                    journaled.add(post_id)
                    if self._handle_post(run_id, meta, outcomes) == "read_failed":
                        # The post got no decision record, so the cursor must not pass
                        # it: stop this run's paging and let the next tick retry from
                        # the last decided seq instead of losing the post for good.
                        break
                else:
                    if not page.get("hasMore") or page.get("nextSince") is None:
                        break
                    cursor = max(cursor, int(page["nextSince"]))
                    continue
                break

    def _handle_post(self, run_id, meta, outcomes):
        post_id = meta["postId"]
        base = {"postId": post_id, "runId": run_id, "seq": meta["seq"],
                "authorDispatchId": meta.get("authorDispatchId"),
                "title": meta.get("title")}
        try:
            post = self.board.read(run_id, post_id)
        except Exception as error:  # noqa: BLE001
            # No decision record is written, so the post stays discoverable: the caller
            # stops this run's paging and the next tick retries it from the last decided
            # seq rather than dropping a valid candidate on a transport blip.
            outcomes["gaps"].append({"code": "board_post_read_failed", "postId": post_id,
                                     "detail": str(error)[:300]})
            return "read_failed"
        body = (post or {}).get("body")
        fields, problems = parse_patch_summary(body)
        source, reason = validate_candidate(
            fields, branch_prefix=self.integration.get("branchPrefix") or "", git=self.git)
        if reason == "missing_evidence":
            self._append("rejected_missing_evidence", reason=reason, **base)
            return
        if source is None:
            self._append("rejected_invalid_patch_summary",
                         reason=reason or "invalid_fields", problems=problems, **base)
            return
        # Dedupe before the capacity check: a repost of a sha that is already pending or
        # already merged is skipped, never rejected_queue_full — that record must not be
        # able to retire the still-pending candidate sharing the sha. A wrong-branch post
        # was rejected above before ever reaching these sets, so it cannot suppress a
        # later valid post for the same sha either.
        pending, _, merged = self._queue()
        pending_shas = {rec.get("sourceSha") for rec in pending}
        if source["sha"] in merged:
            self._append(SKIPPED_TYPE, reason="source_sha_already_merged",
                         sourceBranch=source["branch"], sourceSha=source["sha"], **base)
            return
        if source["sha"] in pending_shas:
            self._append(SKIPPED_TYPE, reason="source_sha_pending",
                         sourceBranch=source["branch"], sourceSha=source["sha"], **base)
            return
        max_depth = int(self.integration.get("maxQueueDepth") or 0)
        if max_depth and len(pending) >= max_depth:
            self._append("rejected_queue_full", reason="max_queue_depth",
                         sourceBranch=source["branch"], sourceSha=source["sha"], **base)
            return
        extra = {}
        if isinstance(fields.get("scope"), str) and fields["scope"].strip():
            extra["declaredScope"] = fields["scope"].strip()
        self._append(ENQUEUED_TYPE, sourceBranch=source["branch"],
                     sourceSha=source["sha"], **extra, **base)
        outcomes["enqueued"] += 1
        return "enqueued"

    # -- Forgejo PR discovery (integration.forgejo, M3-ext) -------------------------

    def _discover_forgejo(self, outcomes):
        """Page open PRs whose head branch sits under `branchPrefix`; journal each once.

        A PR's `postId` carries its head sha (`forgejo:pr:<index>:<sha>`), so a force-pushed
        head is a new candidate while a re-poll of the same head is a journaled no-op. PRs
        targeting another base branch or another repository are not ours and are never
        journaled — only prefix-matching, main-targeting, same-repo heads produce records.
        """
        journaled = self._journaled_post_ids()
        pending, _, merged = self._queue()
        pending_shas = {rec.get("sourceSha") for rec in pending}
        queue_depth = len(pending)
        max_depth = int(self.integration.get("maxQueueDepth") or 0)
        for page in range(1, DEFAULT_MAX_PAGES + 1):
            try:
                pulls = self._forgejo_api.list_open_pulls(
                    page=page, limit=DEFAULT_PAGE_LIMIT)
            except ForgejoError as error:
                # Same contract as board_inspect_failed: a poll gap stalls discovery,
                # it never kills the tick or drains on stale state.
                outcomes["gaps"].append({"code": "forgejo_poll_failed",
                                         "detail": str(error)[:300]})
                return
            if not pulls:
                return
            for pull in pulls:
                queue_depth = self._handle_forgejo_pull(
                    pull, journaled=journaled, pending_shas=pending_shas,
                    merged=merged, queue_depth=queue_depth,
                    max_depth=max_depth, outcomes=outcomes)
            if len(pulls) < DEFAULT_PAGE_LIMIT:
                return

    def _handle_forgejo_pull(self, pull, *, journaled, pending_shas, merged,
                             queue_depth, max_depth, outcomes):
        index = pull.get("index") if isinstance(pull, dict) else None
        if not isinstance(index, int) or isinstance(index, bool):
            self._append("rejected_invalid_patch_summary", reason="malformed_pull",
                         runId="forgejo", seq=None, postId=None)
            return queue_depth
        base = {"runId": "forgejo", "seq": index, "via": "forgejo_pr",
                "prIndex": index, "title": pull.get("title")}
        head = pull.get("head") or {}
        base_ref = (pull.get("base") or {}).get("ref")
        if base_ref != self.integration.get("mainBranch"):
            return queue_depth  # not a merge candidate for our main; not journaled
        ref = head.get("ref")
        prefix = self.integration.get("branchPrefix") or ""
        if not isinstance(ref, str) or not ref.startswith(prefix):
            return queue_depth
        repo = (head.get("repo") or {}).get("full_name")
        if repo is not None and repo != self.forgejo.get("repository"):
            # A fork head cannot be fetched through this remote; skip, never enqueue.
            self._append(SKIPPED_TYPE, reason="cross_repository_head",
                         sourceBranch=ref if isinstance(ref, str) else None,
                         sourceSha=head.get("sha"), postId="forgejo:pr:%d" % index, **base)
            return queue_depth
        sha = head.get("sha")
        post_id = "forgejo:pr:%d:%s" % (index, sha if isinstance(sha, str) else "invalid")
        base["postId"] = post_id
        if not isinstance(sha, str) or not _GIT_SHA.match(sha):
            self._append("rejected_invalid_patch_summary", reason="invalid_head_sha",
                         problems=["malformed_pull"], **base)
            return queue_depth
        if post_id in journaled:
            return queue_depth
        journaled.add(post_id)
        if sha in merged:
            self._append(SKIPPED_TYPE, reason="source_sha_already_merged",
                         sourceBranch=ref, sourceSha=sha, **base)
            return queue_depth
        if sha in pending_shas:
            self._append(SKIPPED_TYPE, reason="source_sha_pending",
                         sourceBranch=ref, sourceSha=sha, **base)
            return queue_depth
        if max_depth and queue_depth >= max_depth:
            self._append("rejected_queue_full", reason="max_queue_depth",
                         sourceBranch=ref, sourceSha=sha, **base)
            return queue_depth
        self._append(ENQUEUED_TYPE, sourceBranch=ref, sourceSha=sha,
                     authorDispatchId=None, **base)
        pending_shas.add(sha)
        outcomes["enqueued"] += 1
        return queue_depth + 1

    # -- git side ---------------------------------------------------------------------

    def _ensure_worktree(self):
        root = self.worktree
        if not (root / ".git").exists():
            root.mkdir(mode=0o700, parents=True, exist_ok=True)
            _git_out(root, "init", "-q")
        url = self.integration.get("remoteUrl")
        completed = _git(root, "remote", "get-url", "origin")
        if completed.returncode != 0:
            _git_out(root, "remote", "add", "origin", url)
        elif completed.stdout.decode("utf-8", "replace").strip() != url:
            _git_out(root, "remote", "set-url", "origin", url)
        # `git rebase` must not depend on the host's ~/.gitconfig: the intermediate
        # commits it makes are rewritten by `_rewrite_with_trailer`, which restores each
        # original commit's author/committer verbatim, so this identity never lands on main.
        _git_out(root, "config", "user.name", "peer-integrator")
        _git_out(root, "config", "user.email", "peer-integrator@localhost")
        for sandbox in (self.sandbox_home, self.sandbox_tmp):
            sandbox.mkdir(mode=0o700, parents=True, exist_ok=True)
        return root

    def _reset_worktree(self, root):
        _git_out(root, "reset", "--hard", "-q")
        _git_out(root, "clean", "-ffdx", "-q")

    def _fetch_main(self, root):
        """Fetch exactly the main ref — never a wildcard refspec."""
        main = self.integration["mainBranch"]
        return _git_out(root, "fetch", "origin",
                        "+refs/heads/%s:refs/remotes/origin/%s" % (main, main)).strip()

    def _main_ref(self):
        return "origin/" + self.integration["mainBranch"]

    def _reconcile(self, root, outcomes):
        """Write the `merge_ok` a crash stole: pushed commits found by trailer scan.

        One complete `merge_ok` per pushed source: `newMainSha` is the newest commit on
        `origin/<main>` carrying that source's trailer; branch/post metadata is preserved
        from a still-pending candidate when one exists and stays `null` otherwise, and
        `verifyDurationMs` is `null` because the verify that ran is not recoverable.
        `observedAt` is the integrator's own clock — the commit's author/committer
        timestamp is candidate-controlled and must not be paired with a current usage
        snapshot as if it were observed now.

        Returns False when the scan could not run to completion (fetch failure or a
        missing main ref); the caller must then leave the pending queue untouched —
        draining on top of an incomplete reconcile could re-merge a pushed source.
        """
        try:
            self._fetch_main(root)
        except RuntimeError as error:
            outcomes["gaps"].append({"code": "reconcile_fetch_failed",
                                     "detail": str(error)[:300]})
            return False
        ref = self._main_ref()
        if _git(root, "rev-parse", "--verify", "--quiet", ref).returncode != 0:
            outcomes["gaps"].append({"code": "main_ref_missing", "ref": ref})
            return False
        # On a Forgejo remote only merge commits are scanned: the PR's own commits keep
        # candidate-controlled messages, so a forged `Peer-Source-Sha` inside one must
        # never map a source sha onto main history.
        trailers = _scan_main_trailers(root, ref, merges_only=self.forgejo is not None)
        pending, _, merged = self._queue()
        pending_by_sha = {rec.get("sourceSha"): rec for rec in pending}
        resolved = set()
        for source_sha in sorted(trailers):
            if source_sha in merged:
                continue
            commit_sha = trailers[source_sha]
            # The batch scan parses candidate-controlled message bytes; confirm on the
            # named commit itself that its trailer block really declares this source.
            # A failed read is unresolved, not negative: report it and report the
            # reconcile incomplete so the caller leaves the pending queue untouched.
            try:
                actual = _commit_source_sha(root, commit_sha)
            except RuntimeError as error:
                outcomes["gaps"].append({"code": "trailer_read_failed",
                                         "sourceSha": source_sha,
                                         "commitSha": commit_sha,
                                         "detail": str(error)[:300]})
                return False
            if actual != source_sha:
                outcomes["gaps"].append({"code": "trailer_unverified",
                                         "sourceSha": source_sha,
                                         "commitSha": commit_sha})
                continue
            candidate = pending_by_sha.get(source_sha) or {}
            self._append(
                "merge_ok", newMainSha=commit_sha, sourceSha=source_sha,
                sourceBranch=candidate.get("sourceBranch"),
                postId=candidate.get("postId"),
                runId=candidate.get("runId"), seq=candidate.get("seq"),
                verifyDurationMs=None, reconciled=True, via="trailer_scan",
                observedAt=self._clock(),
                cumulativeUsageSnapshot=self._usage())
            resolved.add(source_sha)
            outcomes["reconciled"] += 1
        if self.forgejo is not None:
            # Second recovery channel: a PR the API reports merged but whose merge commit
            # carried no usable trailer (or whose branch is already gone) still resolves
            # through the PR state plus the merge-commit parent scan.
            return self._reconcile_forgejo_pulls(
                root, outcomes, pending_by_sha, merged, resolved)
        return True

    def _reconcile_forgejo_pulls(self, root, outcomes, pending_by_sha, merged, resolved):
        """Write `merge_ok` for pending PR candidates the API already reports merged."""
        complete = True
        for source_sha in sorted(pending_by_sha):
            if source_sha in merged or source_sha in resolved:
                continue
            candidate = pending_by_sha[source_sha]
            index = candidate.get("prIndex")
            if not isinstance(index, int) or isinstance(index, bool):
                continue
            try:
                pull = self._forgejo_api.get_pull(index)
            except ForgejoError as error:
                outcomes["gaps"].append({"code": "forgejo_pr_read_failed",
                                         "prIndex": index,
                                         "detail": str(error)[:300]})
                complete = False
                continue
            if not _pull_request_merged(pull):
                continue
            commit_sha = _find_merge_commit(root, self._main_ref(), source_sha)
            if commit_sha is None:
                # Merged per the API but no merge commit names the source as a parent:
                # unresolved, so the reconcile is incomplete and the drain stays off.
                outcomes["gaps"].append({"code": "merge_commit_unresolved",
                                         "sourceSha": source_sha, "prIndex": index})
                complete = False
                continue
            self._append(
                "merge_ok", newMainSha=commit_sha, sourceSha=source_sha,
                sourceBranch=candidate.get("sourceBranch"),
                postId=candidate.get("postId"),
                runId=candidate.get("runId"), seq=candidate.get("seq"),
                prIndex=index, verifyDurationMs=None, reconciled=True,
                via="forgejo_pr_state", observedAt=self._clock(),
                cumulativeUsageSnapshot=self._usage())
            resolved.add(source_sha)
            outcomes["reconciled"] += 1
        return complete

    def _usage(self):
        snapshot = None
        if self._usage_snapshot is not None:
            try:
                snapshot = self._usage_snapshot()
            except Exception:  # noqa: BLE001 - usage is evidence garnish, never a gate
                snapshot = None
        if not isinstance(snapshot, dict):
            snapshot = {"tokens": None, "coverage": "unknown"}
        return snapshot

    # -- merge pipeline ---------------------------------------------------------------

    def _process(self, candidate, root, outcomes):
        post_id = candidate.get("postId")
        source_sha = candidate.get("sourceSha")
        source_branch = candidate.get("sourceBranch")
        common = {"postId": post_id, "sourceBranch": source_branch,
                  "sourceSha": source_sha}
        try:
            self._fetch_main(root)
        except RuntimeError as error:
            self._append("merge_fail", stage="fetch", reason="origin_fetch_failed",
                         detail=str(error)[:300], **common)
            outcomes["failed"] += 1
            return
        fetched = _git(root, "fetch", "origin", "refs/heads/" + source_branch)
        if fetched.returncode != 0:
            self._append("merge_fail", stage="fetch", reason="branch_fetch_failed",
                         detail=fetched.stderr.decode("utf-8", "replace").strip()[:300],
                         **common)
            outcomes["failed"] += 1
            return
        tip = _git_out(root, "rev-parse", "FETCH_HEAD").strip()
        if tip != source_sha:
            self._append("merge_fail", stage="fetch", reason="head_sha_not_branch_tip",
                         branchTip=tip, **common)
            outcomes["failed"] += 1
            return
        ancestor = _git(root, "merge-base", "--is-ancestor", source_sha, self._main_ref())
        if ancestor.returncode == 0:
            main_sha = _git_out(root, "rev-parse", self._main_ref()).strip()
            self._append("merge_ok", newMainSha=main_sha, **common,
                         verifyDurationMs=None, alreadyMerged=True,
                         cumulativeUsageSnapshot=self._usage())
            outcomes["merged"] += 1
            return
        if ancestor.returncode != 1:
            self._append("merge_fail", stage="merge_base",
                         reason="ancestor_check_failed", **common)
            outcomes["failed"] += 1
            return
        try:
            # §4.2.2 order: detached main first, then the candidate is replayed onto it.
            self._reset_worktree(root)
            _git_out(root, "checkout", "--detach", "-q", self._main_ref())
            rebased = _git(root, "rebase", self._main_ref(), source_sha)
        except RuntimeError as error:
            self._append("merge_fail", stage="checkout", reason=str(error)[:300], **common)
            outcomes["failed"] += 1
            return
        if rebased.returncode != 0:
            unmerged = _git_out(root, "ls-files", "-u")
            conflicts = sorted({line.split("\t", 1)[1] for line in unmerged.splitlines()
                                if "\t" in line})
            _git(root, "rebase", "--abort")
            self._append("merge_conflict", conflicts=sorted(conflicts), **common)
            outcomes["conflicts"] += 1
            return
        # A Forgejo candidate is merged server-side under branch protection, so there is
        # no rewritten tip to push: the local rebase exists to prove applicability and to
        # feed `verifyCommand`, and the `Peer-Source-Sha` trailer rides in the merge
        # commit message the API call supplies instead of in rewritten commits.
        forgejo_pr = candidate.get("prIndex")
        try:
            if forgejo_pr is None:
                new_tip = _rewrite_with_trailer(root, base=self._main_ref(),
                                                sha=source_sha)
            else:
                new_tip = _git_out(root, "rev-parse", "HEAD").strip()
        except RuntimeError as error:
            self._append("merge_fail", stage="rewrite", reason=str(error)[:300], **common)
            outcomes["failed"] += 1
            return
        try:
            verify = self._verify(root)
        except Exception as error:  # noqa: BLE001 - a spawn-level failure is candidate
            # evidence (e.g. the verify executable vanished), journaled as merge_fail so
            # the drain moves on to the next candidate instead of killing the tick.
            self._append("merge_fail", stage="verify", reason="verify_spawn_error",
                         detail=str(error)[:300], **common)
            outcomes["failed"] += 1
            return
        if verify["timedOut"] or verify["exitCode"] != 0:
            self._append("merge_fail", stage="verify",
                         reason="verify_timeout" if verify["timedOut"] else "verify_failed",
                         exitCode=verify["exitCode"], timedOut=verify["timedOut"],
                         verifyDurationMs=_duration_ms(verify), **common)
            outcomes["failed"] += 1
            return
        # The verifier ran inside this worktree and could have moved HEAD (e.g. created
        # a commit). What was verified is `new_tip`, nothing else: drift means the
        # worktree no longer matches the verified commit, so refuse to push.
        if _git_out(root, "rev-parse", "HEAD").strip() != new_tip:
            self._append("merge_fail", stage="verify", reason="head_drift",
                         verifyDurationMs=_duration_ms(verify), **common)
            outcomes["failed"] += 1
            return
        if forgejo_pr is not None:
            self._merge_forgejo_pull(root, candidate, common, verify, outcomes)
            return
        # Push the exact verified commit, non-force; the remote FF check is the CAS.
        pushed = _git(root, "push", "origin",
                      "%s:refs/heads/%s" % (new_tip, self.integration["mainBranch"]))
        if pushed.returncode != 0:
            detail = pushed.stderr.decode("utf-8", "replace").strip()[-300:]
            self._append("merge_fail", stage="push", reason="push_rejected",
                         detail=detail, verifyDurationMs=_duration_ms(verify), **common)
            outcomes["failed"] += 1
            return
        self._append("merge_ok", newMainSha=new_tip, **common,
                     verifyDurationMs=_duration_ms(verify),
                     cumulativeUsageSnapshot=self._usage())
        outcomes["merged"] += 1

    def _merge_forgejo_pull(self, root, candidate, common, verify, outcomes):
        """Merge one verified PR candidate through the Forgejo API (branch protection).

        The API call carries `head_commit_id` so a moved PR head is refused server-side,
        and a merge-commit message containing the `Peer-Source-Sha` trailer. Whatever the
        API answered, `origin/<main>` is the authority afterwards: the source sha being an
        ancestor of main — true for every merge-style merge — is what turns an
        already-merged rejection into `merge_ok` instead of a false failure, which is also
        the crash window between the API call and the journal write.
        """
        source_sha = candidate["sourceSha"]
        index = candidate["prIndex"]
        message = "Peer Swarm integrator merge\n\n%s: %s\n" % (TRAILER_KEY, source_sha)
        api_merged = False
        api_error = None
        try:
            self._forgejo_api.merge_pull_request(
                index, head_sha=source_sha, message=message)
            api_merged = True
        except ForgejoError as error:
            api_error = error
        try:
            self._fetch_main(root)
        except RuntimeError as error:
            self._append("merge_fail", stage="merge", reason="origin_fetch_failed",
                         detail=str(error)[:300],
                         verifyDurationMs=_duration_ms(verify), **common)
            outcomes["failed"] += 1
            return
        ancestor = _git(root, "merge-base", "--is-ancestor",
                        source_sha, self._main_ref())
        if ancestor.returncode == 0:
            new_main = _find_merge_commit(root, self._main_ref(), source_sha)
            if new_main is None:
                trailers = _scan_main_trailers(root, self._main_ref(), merges_only=True)
                new_main = trailers.get(source_sha)
            self._append(
                "merge_ok", newMainSha=new_main, **common,
                verifyDurationMs=_duration_ms(verify),
                alreadyMerged=not api_merged,
                via="forgejo_merge" if api_merged else "forgejo_observed",
                cumulativeUsageSnapshot=self._usage())
            outcomes["merged"] += 1
            return
        if ancestor.returncode != 1:
            self._append("merge_fail", stage="merge", reason="ancestor_check_failed",
                         verifyDurationMs=_duration_ms(verify), **common)
            outcomes["failed"] += 1
            return
        if api_merged:
            # The API claimed success but main does not contain the source: an
            # unverifiable merge is journaled as a failure, never silently retried into
            # a second merge attempt against an already-merged PR.
            self._append("merge_fail", stage="merge",
                         reason="forgejo_merge_unverified",
                         verifyDurationMs=_duration_ms(verify), **common)
            outcomes["failed"] += 1
            return
        detail = "%s %s" % (api_error.status, api_error.detail) \
            if api_error is not None else "unknown"
        self._append("merge_fail", stage="merge", reason="forgejo_merge_rejected",
                     detail=detail[:300],
                     verifyDurationMs=_duration_ms(verify), **common)
        outcomes["failed"] += 1

    def _verify(self, root):
        command = list(self.integration.get("verifyCommand") or [])
        env = runner.sanitize_environment(
            os.environ, home=self.sandbox_home, temp=self.sandbox_tmp,
            threads=self.verify_threads)
        timeout_ms = int(self.integration.get("verifyTimeoutMs") or 0)
        limits = dict(self.integration.get("verifyLimits") or {})
        limits["wallSeconds"] = max(timeout_ms, 1) / 1000.0
        limits["outputBytes"] = self.verify_output_bytes
        return runner.run(command, cwd=root, env=env, limits=limits)

    # -- status + entry -----------------------------------------------------------------

    def _write_status(self, outcomes):
        pending, _, _ = self._queue()
        status = {
            "schemaVersion": 1,
            "kind": "peer_integrator_status",
            "observedAt": self._clock(),
            "mainBranch": self.integration.get("mainBranch"),
            "remoteUrl": self.integration.get("remoteUrl"),
            "pending": [{"postId": r.get("postId"), "sourceBranch": r.get("sourceBranch"),
                         "sourceSha": r.get("sourceSha"), "seq": r.get("seq")}
                        for r in pending[:32]],
            "pendingCount": len(pending),
            "journalRecords": len(self.journal.read()),
            "lastOutcomes": {k: v for k, v in outcomes.items() if k != "gaps"},
            "gaps": outcomes["gaps"][:16],
        }
        try:
            status["mainSha"] = _git_out(self.worktree, "rev-parse",
                                         self._main_ref()).strip()
        except Exception:  # noqa: BLE001 - status is read-only garnish
            status["mainSha"] = None
        replace_json(self.state_dir / STATUS_FILE, status)

    def tick(self):
        """One deterministic pass: reconcile, discover, drain. Returns the outcome counts."""
        outcomes = {"reconciled": 0, "enqueued": 0, "merged": 0, "conflicts": 0,
                    "failed": 0, "gaps": []}
        try:
            with directory_lock(self.state_dir, "integrator"):
                root = self._ensure_worktree()
                reconciled = self._reconcile(root, outcomes)
                self._discover(outcomes)
                if reconciled:
                    # Drain only after the trailer scan covered every scanned source:
                    # on an incomplete reconcile a pushed-but-unjournaled source would
                    # still sit in the pending queue and could be merged twice.
                    depth = max(int(self.integration.get("maxQueueDepth") or 64), 1)
                    drained = 0
                    while drained < depth:
                        pending, _, _ = self._queue()
                        if not pending:
                            break
                        self._process(pending[0], root, outcomes)
                        drained += 1
                self._write_status(outcomes)
        except LockBusy:
            refuse("peer_integrator_exists", stateDir=str(self.state_dir),
                   reason="another_integrator_holds_the_lock")
        return outcomes


def _open_state_dir(state_dir):
    directory = Path(state_dir).expanduser()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    # `directory_lock` requires a canonical path; a state dir under a symlinked
    # parent (e.g. /var -> /private/var) must be resolved before locking.
    directory = directory.resolve()
    info = directory.stat()
    if (not directory.is_dir() or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o700):
        refuse("peer_state_dir_invalid", path=str(directory),
               reason="owner_only_directory_required")
    return directory


def _duration_ms(result):
    wall = result.get("wallSeconds")
    if isinstance(wall, (int, float)) and not isinstance(wall, bool):
        return int(round(wall * 1000))
    return None


# ---------------------------------------------------------------------------
# local bare-repo protection fixture (pre-receive hook)
#
# Same-UID boundary, stated plainly: every Peer Worker and the integrator run as the same
# user, so this hook cannot tell them apart and is NOT an authorization boundary. It only
# stops the two accidents the design names — a non-fast-forward `main` update and a
# `main` deletion — for repositories that have no Forgejo branch protection in front of
# them. A malicious same-UID actor can bypass it; that is what the deployment's real
# remote protection (or the deferred Forgejo `bearerFile` path) is for.

PRE_RECEIVE_HOOK_TEMPLATE = """#!/bin/sh
# peer-swarm integrator pre-receive guard (issue #608).
# Rejects non-fast-forward updates and deletion of refs/heads/{main_branch}.
# Same-UID actors can bypass this; it guards accidents, not adversaries.
zero=0000000000000000000000000000000000000000
main_ref=refs/heads/{main_branch}
status=0
while read old new ref; do
  if [ "$ref" = "$main_ref" ]; then
    if [ "$new" = "$zero" ]; then
      echo "peer-integrator: refusing to delete $main_ref" >&2
      status=1
      continue
    fi
    if [ "$old" != "$zero" ] && ! git merge-base --is-ancestor "$old" "$new" 2>/dev/null; then
      echo "peer-integrator: refusing non-fast-forward update of $main_ref" >&2
      status=1
    fi
  fi
done
exit $status
"""


def pre_receive_hook_script(*, main_branch="main"):
    if (not re.match(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$", main_branch)
            or ".." in main_branch):
        refuse("peer_integrator_hook_invalid", field="mainBranch")
    return PRE_RECEIVE_HOOK_TEMPLATE.replace("{main_branch}", main_branch)


def install_pre_receive_hook(bare_repo, *, main_branch="main", replace=False):
    """Install the guard into `<bare_repo>/hooks/pre-receive`; returns the hook path.

    Refuses to overwrite a hook it did not write unless `replace=True` — a pre-existing
    hook is someone's policy and silently replacing it would be a downgrade.
    """
    hooks = Path(bare_repo) / "hooks"
    if not hooks.is_dir():
        refuse("peer_integrator_hook_invalid", reason="hooks_dir_missing",
               path=str(hooks))
    target = hooks / "pre-receive"
    if target.exists() and not replace:
        refuse("peer_integrator_hook_exists", path=str(target),
               reason="pre_receive_already_installed")
    target.write_text(pre_receive_hook_script(main_branch=main_branch))
    target.chmod(0o755)
    fsync_dir(hooks)
    return target
