"""Independent Merge Train scheduler and parallel Verifier Pool (multi-host-scaling §3.3, #663).

Upgrades the single-machine serial `integrator.py` into a standalone Merge Train engine:

* **Pre-screening**: reads `patch_summary` posts strictly through the read-only `BoardClient`
  (never writes to Board), validates `branch=` / `head_sha=` / non-placeholder `evidence=`,
  verifies the fetched branch tip matches `head_sha` verbatim, and checks
  `git diff --name-only -z --no-renames origin/<main>...<head_sha>` against trusted
  authenticated-identity scope policy and `protected_paths`. Self-declared `scope=` may only
  narrow trusted policy, never widen it; violations are journaled as `rejected_scope_violation`.
* **Disjoint Batching**: packs up to `K` (`integration.mergeTrain.batchSize`, default 12)
  candidates with mutually disjoint changed-file sets, rebases them sequentially onto the base
  commit stamping `Peer-Source-Sha` trailers, and isolates single-branch conflicts as
  `merge_conflict` without blocking the rest of the batch.
* **Parallel Verification & `O(log K)` Bisection**: dispatches batch commits to an independent
  `VerifierPool` (`verifierConcurrency` isolated worktrees running `verifyCommand` via
  `runner.py`'s `setrlimit` + `start_new_session` + process-group `SIGKILL`). Passing batches
  land with one atomic CAS fast-forward push (`merge-base --is-ancestor` +
  `--force-with-lease=refs/heads/<main>:<base_sha>`). Failing batches bisect into halves
  verified in parallel (`O(log K)` rounds); after one half lands and advances `main`, its
  sibling is always rebuilt and re-verified on the new `main` before pushing.
* **Speculative Pipeline (`maxSpeculativeBatches`)**: optionally assembles and verifies
  Batch N+1 on Batch N's pre-merged HEAD in parallel; speculative tips and buffered journal
  records are committed only when Batch N lands at that exact HEAD, and discarded otherwise.
* **Verifier Fault Tolerance & Crash Idempotency**: verifier crashes/unhealthy workers/timeouts
  SIGKILL the process group and reassign to a healthy verifier; infrastructure exhaustion
  records a gap and keeps candidates pending/retryable (never a terminal `merge_fail`).
  On startup/tick, `origin/<main>` `Peer-Source-Sha` trailers reconcile against
  `integrator.jsonl` before any candidate is drained.
* **File-backed Git Auth**: `bearerFile` is validated via `forgejo.read_token_file` and
  injected only into the integrator's own `git fetch`/`git push` via an ephemeral `0o600`
  include file scoped to `[http "<remoteUrl>"]`, never placed in argv, env, logs, or verifier
  sandboxes. Same-UID filesystem permissions are a cooperative tier-1 sandbox boundary, not
  kernel isolation.
"""

import argparse
import concurrent.futures
import contextlib
import json
import os
import queue
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path

from coordinator_io import LockBusy, directory_lock, now, replace_json

from . import plan as plan_module
from . import runner
from .board_client import board_client_for
from .errors import refuse
from .forgejo import ForgejoClient, read_token_file
from .github import GitHubPrClient
from .pr_api import PrApiError
from .integrator import (
    DEFAULT_MAX_PAGES,
    DEFAULT_PAGE_LIMIT,
    ENQUEUED_TYPE,
    INTEGRATOR_JOURNAL,
    SANDBOX_DIR,
    SKIPPED_TYPE,
    STATUS_FILE,
    TERMINAL_TYPES,
    TRAILER_KEY,
    VERIFY_OUTPUT_BYTES,
    VERIFY_THREADS,
    WORKTREE_DIR,
    _GIT_SHA,
    _commit_source_sha,
    _duration_ms,
    _find_merge_commit,
    _git,
    _git_env,
    _git_out,
    _open_state_dir,
    _pull_request_merged,
    _rewrite_with_trailer,
    _scan_main_trailers,
    parse_patch_summary,
    validate_candidate,
)
from .journal import AppendLog
from .native import NativeClient

DEFAULT_BATCH_SIZE = 12
DEFAULT_MAX_SPECULATIVE = 0
DEFAULT_VERIFIER_CONCURRENCY = 4
AUTH_DIR = "auth"
VERIFIERS_DIR = "verifiers"
# PR publish attempts per drain round when `origin/<main>` keeps advancing
# between verification and the hosted merge call.
PR_PUBLISH_ATTEMPTS = 2


# Pause marker (#717 AD9): when present in the state dir, `tick` reconciles and
# discovers but never drains/publishes. Written/removed only by the Center's
# server-validated `merge-train` action, never by a renderer.
PAUSE_FILE = "merge-train-paused.json"


def _is_pr_candidate(record):
    """True for journal candidates that publish through the hosted PR merge API."""
    index = record.get("prIndex")
    return isinstance(index, int) and not isinstance(index, bool)


def _pr_identity_fields(record):
    """Optional PR identity carried onto outcome records (issue #703 AD8)."""
    fields = {}
    for key in ("prIndex", "prUrl", "taskKey"):
        value = record.get(key)
        if value is not None:
            fields[key] = value
    via = record.get("via")
    if via is not None:
        fields["sourceVia"] = via
    return fields


_BATCH_CAR_FIELDS = ("postId", "prIndex", "prUrl", "sourceSha", "sourceBranch",
                     "taskKey", "via")


def _batch_summary(index, assembled):
    """Sanitized composition of one assembled (board) batch for the status doc (#717).

    Only board candidates enter disjoint batches; PR candidates publish serially
    and never appear here. Host paths are never included.
    """
    cars = []
    for entry in assembled.get("applied") or []:
        candidate = entry.get("candidate") or {}
        car = {key: candidate[key] for key in _BATCH_CAR_FIELDS
               if candidate.get(key) is not None}
        if entry.get("commitSha") is not None:
            car["commitSha"] = entry["commitSha"]
        cars.append(car)
    conflict_files = sorted({
        name
        for entry in assembled.get("bufferedConflicts") or []
        for name in (entry.get("conflicts") or [])
    })
    return {
        "batchIndex": index,
        "speculative": bool(assembled.get("speculative")),
        "baseSha": assembled.get("baseSha"),
        "tipSha": assembled.get("tipSha"),
        "candidates": cars,
        "conflictFiles": conflict_files,
    }


# ---------------------------------------------------------------------------
# file-backed Git transport auth (never in argv, env, logs or verifier sandboxes)


def _escape_git_config_string(value):
    return value.replace("\\", "\\\\").replace('"', '\\"')


@contextlib.contextmanager
def _git_auth_args(state_dir, remote_url, token):
    """Yield extra `git` args injecting Bearer auth scoped strictly to `remote_url`.

    The token is written to an owner-only (`0o600`) ephemeral file inside `state_dir/auth/`
    (`0o700`), passed via `-c include.path=<file>`, and unlinked immediately in `finally`.
    Same-UID filesystem permissions are a cooperative tier-1 boundary, not kernel isolation.
    """
    if not token:
        yield []
        return
    if "\n" in token or "\r" in token or "\n" in remote_url or "\r" in remote_url:
        refuse("peer_integration_invalid", field="bearerFile",
               reason="control_character_not_allowed")
    auth_dir = Path(state_dir) / AUTH_DIR
    auth_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    cfg_path = auth_dir / ("git-auth-%s.cfg" % secrets.token_hex(12))
    content = (
        '[http "%s"]\n'
        '\textraHeader = Authorization: Bearer %s\n'
    ) % (_escape_git_config_string(remote_url), token)
    fd = os.open(cfg_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.write(fd, content.encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)
    try:
        yield ["-c", "include.path=" + str(cfg_path)]
    finally:
        try:
            cfg_path.unlink()
        except OSError:
            pass


# ---------------------------------------------------------------------------
# scope policy (trusted Board identity + NUL-safe no-rename diff)


def _clean_policy_prefix(prefix):
    """Validate one allowed/protected path prefix; reject empty, dot, whitespace or backslash."""
    if not isinstance(prefix, str) or not prefix or prefix != prefix.strip():
        return None
    if "\\" in prefix or "\x00" in prefix or prefix.startswith("/"):
        return None
    clean = prefix.rstrip("/")
    if not clean or clean in (".", ".."):
        return None
    parts = clean.split("/")
    if any(part in ("", ".", "..") for part in parts):
        return None
    return clean


def _parse_declared_scope(raw):
    """Return `(prefixes, valid)`. An invalid/empty-segment token fails closed."""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return [], True
    if not isinstance(raw, str):
        return [], False
    parts = []
    for chunk in raw.replace(",", " ").split():
        cleaned = _clean_policy_prefix(chunk)
        if cleaned is None:
            return [], False
        parts.append(cleaned)
    return parts, bool(parts)


def _path_matches_prefix(path, clean_prefix):
    """Exact POSIX path check preserving raw Git path bytes (no whitespace/backslash folding)."""
    if not isinstance(path, str) or not clean_prefix:
        return False
    return path == clean_prefix or path.startswith(clean_prefix + "/")


def _diff_changed_files(root, main_ref, source_sha):
    """Return frozenset of exact changed paths via NUL-safe `--no-renames` diff."""
    return _diff_changed_files_spec(root, "%s...%s" % (main_ref, source_sha))


def _diff_changed_files_range(root, base_sha, tip_sha):
    """Return frozenset of exact changed paths across `base_sha..tip_sha` (post-rebase check)."""
    return _diff_changed_files_spec(root, "%s..%s" % (base_sha, tip_sha))


def _diff_changed_files_spec(root, spec):
    completed = _git(root, "diff", "--name-only", "-z", "--no-renames", spec)
    if completed.returncode != 0:
        raise RuntimeError(
            "git diff failed: " +
            completed.stderr.decode("utf-8", "replace").strip()[:300]
        )
    paths = []
    for item in completed.stdout.split(b"\x00"):
        if not item:
            continue
        try:
            paths.append(item.decode("utf-8"))
        except UnicodeDecodeError as error:
            raise RuntimeError("non_utf8_git_path: %s" % error)
    return frozenset(paths)


def _validate_prefix_list(raw_list, *, field):
    if not isinstance(raw_list, (list, tuple, set, frozenset)):
        refuse("peer_integration_invalid", field=field, reason="list_required")
    cleaned = []
    for idx, item in enumerate(raw_list):
        val = _clean_policy_prefix(item)
        if val is None:
            refuse("peer_integration_invalid", field="%s[%d]" % (field, idx),
                   reason="invalid_scope_prefix")
        cleaned.append(val)
    return tuple(cleaned)


def load_scope_policy(path):
    """Load and validate an operator scope policy JSON file for the standalone CLI."""
    target = Path(path)
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        refuse("peer_integration_invalid", field="scopePolicy",
               reason="unreadable_policy", detail=str(error)[:200])
    if not isinstance(raw, dict):
        refuse("peer_integration_invalid", field="scopePolicy", reason="object_required")
    if raw.get("schemaVersion") != 1:
        refuse("peer_integration_invalid", field="scopePolicy.schemaVersion",
               reason="unsupported_schema_version")
    allowed_raw = raw.get("allowedScopes")
    if not isinstance(allowed_raw, dict) or not allowed_raw:
        refuse("peer_integration_invalid", field="scopePolicy.allowedScopes",
               reason="non_empty_author_map_required")
    allowed = {}
    for author_id, prefixes in allowed_raw.items():
        if not isinstance(author_id, str) or not author_id.strip() or author_id != author_id.strip():
            refuse("peer_integration_invalid", field="scopePolicy.allowedScopes",
                   reason="invalid_author_id")
        validated = _validate_prefix_list(
            prefixes, field="scopePolicy.allowedScopes." + author_id
        )
        if not validated:
            refuse("peer_integration_invalid",
                   field="scopePolicy.allowedScopes." + author_id,
                   reason="non_empty_prefixes_required")
        allowed[author_id] = validated
    protected_raw = raw.get("protectedPaths", [])
    protected = _validate_prefix_list(protected_raw, field="scopePolicy.protectedPaths")
    return allowed, protected


def check_scope_policy(changed_files, *, author_id=None, declared_scope=None,
                       allowed_scopes=None, protected_paths=None):
    """Evaluate changed files against trusted identity policy, protected paths, and narrowing scope.

    `allowed_scopes` may be:
      - `None`: no allowlist restriction (only `protected_paths` and `declared_scope` apply);
      - `dict[str, sequence[str]]`: trusted policy keyed strictly by authenticated Board
        `authorDispatchId` (missing/unknown author fails closed);
      - `sequence[str]`: global allowed path prefixes.

    Empty/invalid allow prefixes fail closed. Candidate `declared_scope` may only *narrow*
    the trusted policy, never widen it. Raw Git path bytes are preserved verbatim.
    Returns `(ok, reason, violations)`.
    """
    protected = []
    for item in (protected_paths or ()):
        cleaned = _clean_policy_prefix(item)
        if cleaned is None:
            return False, "invalid_protected_policy", sorted(changed_files)
        protected.append(cleaned)

    declared, declared_ok = _parse_declared_scope(declared_scope)
    if not declared_ok:
        return False, "invalid_declared_scope", sorted(changed_files)

    trusted_prefixes = None
    if isinstance(allowed_scopes, dict):
        if not isinstance(author_id, str) or not author_id or author_id not in allowed_scopes:
            return False, "author_not_in_scope_policy", sorted(changed_files)
        raw_prefixes = allowed_scopes[author_id]
        if not isinstance(raw_prefixes, (list, tuple, set, frozenset)) or not raw_prefixes:
            return False, "author_scope_empty", sorted(changed_files)
        trusted_prefixes = []
        for item in raw_prefixes:
            cleaned = _clean_policy_prefix(item)
            if cleaned is None:
                return False, "invalid_scope_policy", sorted(changed_files)
            trusted_prefixes.append(cleaned)
    elif allowed_scopes is not None:
        if not isinstance(allowed_scopes, (list, tuple, set, frozenset)) or not allowed_scopes:
            return False, "invalid_scope_policy", sorted(changed_files)
        trusted_prefixes = []
        for item in allowed_scopes:
            cleaned = _clean_policy_prefix(item)
            if cleaned is None:
                return False, "invalid_scope_policy", sorted(changed_files)
            trusted_prefixes.append(cleaned)

    violations = []
    reason = None
    for path in sorted(changed_files):
        if any(_path_matches_prefix(path, prot) for prot in protected):
            violations.append(path)
            reason = reason or "protected_path_touched"
            continue
        if trusted_prefixes is not None and not any(
                _path_matches_prefix(path, pref) for pref in trusted_prefixes):
            violations.append(path)
            reason = reason or "outside_allowed_scope"
            continue
        if declared and not any(_path_matches_prefix(path, pref) for pref in declared):
            violations.append(path)
            reason = reason or "outside_declared_scope"
    if violations:
        return False, reason or "scope_violation", violations
    return True, None, []


# ---------------------------------------------------------------------------
# parallel Verifier Pool (reuses runner.py tier-1 cooperative sandbox)


class LocalVerifier:
    """One isolated verifier slot with its own worktree and `runner.py` sandbox."""

    def __init__(self, verifier_id, root_dir, *, verify_command, verify_timeout_ms,
                 verify_limits, verify_threads=VERIFY_THREADS,
                 verify_output_bytes=VERIFY_OUTPUT_BYTES):
        self.verifier_id = verifier_id
        self.root_dir = Path(root_dir)
        self.worktree = self.root_dir / "worktree"
        self.sandbox_home = self.root_dir / "home"
        self.sandbox_tmp = self.root_dir / "tmp"
        self.verify_command = list(verify_command)
        self.verify_timeout_ms = int(verify_timeout_ms)
        self.verify_limits = dict(verify_limits)
        self.verify_threads = verify_threads
        self.verify_output_bytes = verify_output_bytes
        self.healthy = True
        self.in_use = False

    def _prepare(self, source_repo, commit_sha):
        self.root_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        for directory in (self.sandbox_home, self.sandbox_tmp):
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        if not (self.worktree / ".git").exists():
            self.worktree.mkdir(mode=0o700, parents=True, exist_ok=True)
            _git_out(self.worktree, "init", "-q")
            _git_out(self.worktree, "config", "user.name", "peer-verifier")
            _git_out(self.worktree, "config", "user.email", "peer-verifier@localhost")
        fetched = _git(self.worktree, "fetch", "--quiet", str(source_repo), commit_sha)
        if fetched.returncode != 0:
            raise RuntimeError(
                "verifier fetch failed: " +
                fetched.stderr.decode("utf-8", "replace").strip()[:300]
            )
        _git_out(self.worktree, "checkout", "--detach", "-f", "-q", commit_sha)
        _git_out(self.worktree, "clean", "-ffdx", "-q")

    def verify(self, source_repo, commit_sha):
        """Checkout `commit_sha` from local `source_repo` and execute `verifyCommand`."""
        self._prepare(source_repo, commit_sha)
        env = runner.sanitize_environment(
            os.environ, home=self.sandbox_home, temp=self.sandbox_tmp,
            threads=self.verify_threads)
        limits = dict(self.verify_limits)
        limits["wallSeconds"] = max(self.verify_timeout_ms, 1) / 1000.0
        limits["outputBytes"] = self.verify_output_bytes
        result = runner.run(self.verify_command, cwd=self.worktree, env=env, limits=limits)
        head_drift = False
        if not result["timedOut"] and result["exitCode"] == 0:
            actual = _git_out(self.worktree, "rev-parse", "HEAD").strip()
            head_drift = (actual != commit_sha)
        ok = (not result["timedOut"] and result["exitCode"] == 0 and not head_drift)
        # A wall-clock timeout kills the process group (`runner.run` SIGKILLs the pgid)
        # and is surfaced as `infraError=True` so `VerifierPool` retires this verifier and
        # reassigns the commit to a healthy verifier rather than treating a hung host as a
        # deterministic candidate regression.
        return {
            "ok": ok,
            "infraError": bool(result["timedOut"]),
            "exitCode": result["exitCode"],
            "timedOut": result["timedOut"],
            "signal": result.get("signal"),
            "wallSeconds": result.get("wallSeconds"),
            "headDrift": head_drift,
            "verifierId": self.verifier_id,
            "reason": ("head_drift" if head_drift else
                       ("verify_timeout" if result["timedOut"] else
                        ("verify_failed" if result["exitCode"] != 0 else None))),
        }


class VerifierPool:
    """Bounded pool of independent verifiers with health tracking and failover reassignment."""

    def __init__(self, verifiers):
        if not verifiers:
            refuse("peer_integration_invalid", field="verifierPool", reason="empty")
        self.verifiers = list(verifiers)
        self._available = queue.Queue()
        for verifier in self.verifiers:
            if getattr(verifier, "healthy", True):
                self._available.put(verifier)
        self._lock = threading.Lock()
        self._executor = concurrent.futures.ThreadPoolExecutor(
            max_workers=max(len(self.verifiers), 1),
            thread_name_prefix="peer-verifier",
        )

    def healthy_count(self):
        with self._lock:
            return sum(1 for v in self.verifiers if getattr(v, "healthy", True))

    def snapshot(self):
        """Read-only per-slot state for the Auto Evolve Center view (#717)."""
        with self._lock:
            return [
                {"verifierId": getattr(v, "verifier_id", "verifier"),
                 "healthy": bool(getattr(v, "healthy", True)),
                 "inUse": bool(getattr(v, "in_use", False))}
                for v in self.verifiers
            ]

    def close(self):
        self._executor.shutdown(wait=True)

    def _acquire(self):
        while True:
            with self._lock:
                if not any(getattr(v, "healthy", True) for v in self.verifiers):
                    return None
            try:
                verifier = self._available.get(timeout=0.05)
            except queue.Empty:
                continue
            if getattr(verifier, "healthy", True):
                with self._lock:
                    verifier.in_use = True
                return verifier

    def _release(self, verifier, *, healthy):
        with self._lock:
            verifier.healthy = healthy
            verifier.in_use = False
        if healthy:
            self._available.put(verifier)

    def verify_one(self, source_repo, commit_sha):
        """Verify `commit_sha` on a healthy verifier, failing over on verifier infra errors."""
        attempts = []
        while True:
            verifier = self._acquire()
            if verifier is None:
                return {
                    "ok": False,
                    "infraError": True,
                    "reason": "no_healthy_verifiers",
                    "attempts": attempts,
                    "exitCode": None,
                    "timedOut": False,
                    "wallSeconds": None,
                    "headDrift": False,
                    "verifierId": None,
                }
            vid = getattr(verifier, "verifier_id", "verifier")
            try:
                result = verifier.verify(source_repo, commit_sha)
            except Exception as error:  # noqa: BLE001 - verifier crash -> retire & reassign
                attempts.append({"verifierId": vid, "error": str(error)[:200]})
                self._release(verifier, healthy=False)
                continue
            if not isinstance(result, dict) or result.get("infraError"):
                detail = (result.get("detail") or result.get("reason")
                          if isinstance(result, dict) else "invalid_result")
                attempts.append({"verifierId": vid, "error": str(detail)[:200]})
                self._release(verifier, healthy=False)
                continue
            self._release(verifier, healthy=True)
            if attempts:
                result = dict(result)
                result["reassignedFrom"] = [a["verifierId"] for a in attempts]
            return result

    def submit_one(self, source_repo, commit_sha):
        """Submit one commit verification asynchronously; returns a `Future`."""
        return self._executor.submit(self.verify_one, source_repo, commit_sha)

    def verify_many(self, source_repo, commit_shas):
        """Verify multiple commits in parallel; returns results aligned to `commit_shas`."""
        futures = [self.submit_one(source_repo, sha) for sha in commit_shas]
        return [future.result() for future in futures]


# ---------------------------------------------------------------------------
# Merge Train scheduler


class MergeTrain:
    """Independent Merge Train engine: pre-screen, disjoint batch, parallel verify, bisect, CAS."""

    def __init__(self, state_dir, plan, native, run_ids, *, git="git",
                 usage_snapshot=None, clock=None, verify_threads=VERIFY_THREADS,
                 verify_output_bytes=VERIFY_OUTPUT_BYTES, bearer_file=None,
                 allowed_scopes=None, protected_paths=None, verifier_pool=None,
                 hooks=None, pr_source=None, publish_guard=None,
                 pr_client=None, forgejo_client=None):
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
        self.plan = plan
        self.integration = dict(integration)
        self.native = native
        self.board = board_client_for(plan, native)
        self.run_ids = [run_ids] if isinstance(run_ids, str) else list(run_ids or [])
        self._pr_source = pr_source if callable(pr_source) else None
        self._publish_guard = publish_guard if callable(publish_guard) else None
        self._bearer_token = read_token_file(bearer_file) if bearer_file is not None else None
        forgejo_cfg = integration.get("forgejo")
        github_cfg = integration.get("github")
        configured = [name for name in ("forgejo", "github")
                      if name in integration]
        if len(configured) > 1:
            refuse("peer_integration_invalid", field="integration",
                   reason="ambiguous_pr_provider", supported=configured)
        for name in configured:
            if not isinstance(integration[name], dict):
                refuse("peer_integration_invalid", field="integration." + name,
                       reason="object_required")
        configured_provider = configured[0] if configured else None
        injected = []
        if pr_client is not None:
            injected.append(("pr", pr_client))
        if forgejo_client is not None:
            injected.append(("forgejo", forgejo_client))
        if len(injected) > 1:
            refuse("peer_integration_invalid", field="pr_client",
                   reason="ambiguous_pr_client")
        injected_provider = injected[0][0] if injected else None
        self._pr_api = injected[0][1] if injected else None
        if injected_provider == "pr":
            injected_provider = ("github" if isinstance(self._pr_api, GitHubPrClient)
                                 else "forgejo" if isinstance(self._pr_api, ForgejoClient)
                                 else None)
        if configured_provider and injected_provider \
                and configured_provider != injected_provider:
            refuse("peer_integration_invalid", field="integration",
                   reason="pr_client_provider_mismatch",
                   provider=configured_provider, client=injected_provider)
        self._pr_provider = configured_provider or injected_provider or "forgejo"
        if self._pr_api is None:
            if self._pr_provider == "forgejo" \
                    and isinstance(forgejo_cfg, dict) and self._bearer_token:
                self._pr_api = ForgejoClient(
                    forgejo_cfg["apiUrl"], forgejo_cfg["repository"],
                    self._bearer_token)
            elif self._pr_provider == "github" \
                    and isinstance(github_cfg, dict):
                self._pr_api = GitHubPrClient(github_cfg["repository"])
        if not self.run_ids and self._pr_source is None and self._pr_api is None:
            refuse("peer_integration_invalid", field="run_ids", reason="empty")

        self.git = git
        self._usage_snapshot = usage_snapshot
        self._clock = clock or now
        self.verify_threads = verify_threads
        self.verify_output_bytes = verify_output_bytes
        self.allowed_scopes = allowed_scopes
        self.protected_paths = tuple(protected_paths or ())
        self._hooks = dict(hooks or {})

        mt = integration.get("mergeTrain") or {}
        self.batch_size = max(int(mt.get("batchSize") or DEFAULT_BATCH_SIZE), 1)
        self.max_speculative = max(int(mt.get("maxSpeculativeBatches", DEFAULT_MAX_SPECULATIVE)), 0)
        self.verifier_concurrency = max(
            int(mt.get("verifierConcurrency") or DEFAULT_VERIFIER_CONCURRENCY), 1
        )

        self.journal = AppendLog(self.state_dir / INTEGRATOR_JOURNAL)
        self.worktree = self.state_dir / WORKTREE_DIR
        self.sandbox_home = self.state_dir / SANDBOX_DIR / "home"
        self.sandbox_tmp = self.state_dir / SANDBOX_DIR / "tmp"
        self._owns_pool = verifier_pool is None
        self._pool = verifier_pool
        self._verify_calls = 0
        self._last_batches = []
        self.paused = False
        self._in_flight = []
        self._phase = 'idle'

    def _get_pool(self):
        if self._pool is None:
            verifiers_root = self.state_dir / VERIFIERS_DIR
            verifiers = [
                LocalVerifier(
                    "verifier-%d" % idx,
                    verifiers_root / ("v%d" % idx),
                    verify_command=self.integration["verifyCommand"],
                    verify_timeout_ms=self.integration["verifyTimeoutMs"],
                    verify_limits=self.integration["verifyLimits"],
                    verify_threads=self.verify_threads,
                    verify_output_bytes=self.verify_output_bytes,
                )
                for idx in range(self.verifier_concurrency)
            ]
            self._pool = VerifierPool(verifiers)
        return self._pool

    def _replenish_owned_pool_if_exhausted(self):
        """Replenish an exhausted owned VerifierPool between ticks; never touch caller pools."""
        if self._owns_pool and self._pool is not None and self._pool.healthy_count() == 0:
            self._pool.close()
            self._pool = None

    def close(self):
        if self._owns_pool and self._pool is not None:
            self._pool.close()
            self._pool = None

    # -- journal & queue -------------------------------------------------------------

    def _queue(self):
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

    def _pr_name(self, suffix):
        """Provider-qualified journal/gap name; Forgejo keeps its historical strings."""
        return "%s_%s" % (self._pr_provider or "pr", suffix)

    def _pr_repository(self):
        cfg = self.integration.get(self._pr_provider) or {}
        repo = cfg.get("repository") if isinstance(cfg, dict) else None
        return repo if isinstance(repo, str) else None

    def _journaled_post_ids(self):
        return {r.get("postId") for r in self.journal.read()
                if isinstance(r.get("postId"), str)}

    def _cursor_for(self, run_id):
        high = 0
        for record in self.journal.read():
            if record.get("runId") == run_id and isinstance(record.get("seq"), int):
                high = max(high, record["seq"])
        return high

    def _usage(self):
        snapshot = None
        if self._usage_snapshot is not None:
            try:
                snapshot = self._usage_snapshot()
            except Exception:  # noqa: BLE001
                snapshot = None
        if not isinstance(snapshot, dict):
            snapshot = {"tokens": None, "coverage": "unknown"}
        return snapshot

    # -- git helpers with file-backed auth -------------------------------------------

    def _git_remote(self, root, *args):
        with _git_auth_args(self.state_dir, self.integration["remoteUrl"],
                            self._bearer_token) as auth_args:
            return _git(root, *auth_args, *args)

    def _git_remote_out(self, root, *args):
        completed = self._git_remote(root, *args)
        if completed.returncode != 0:
            raise RuntimeError(
                "git %s failed: %s" % (
                    args[0], completed.stderr.decode("utf-8", "replace").strip()[:400]
                )
            )
        return completed.stdout.decode("utf-8", "replace")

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
        _git_out(root, "config", "user.name", "peer-integrator")
        _git_out(root, "config", "user.email", "peer-integrator@localhost")
        for sandbox in (self.sandbox_home, self.sandbox_tmp):
            sandbox.mkdir(mode=0o700, parents=True, exist_ok=True)
        return root

    def _reset_worktree(self, root):
        _git_out(root, "reset", "--hard", "-q")
        _git_out(root, "clean", "-ffdx", "-q")

    def _main_ref(self):
        return "origin/" + self.integration["mainBranch"]

    def _fetch_main(self, root):
        main = self.integration["mainBranch"]
        return self._git_remote_out(
            root, "fetch", "origin",
            "+refs/heads/%s:refs/remotes/origin/%s" % (main, main)
        ).strip()

    def _main_sha(self, root):
        return _git_out(root, "rev-parse", self._main_ref()).strip()

    # -- discovery (read-only BoardClient) -------------------------------------------

    def _discover(self, outcomes):
        journaled = self._journaled_post_ids()
        for run_id in self.run_ids:
            cursor = self._cursor_for(run_id)
            for _ in range(DEFAULT_MAX_PAGES):
                try:
                    page = self.board.list(
                        run_id, tag="patch_summary", cursor=cursor,
                        limit=DEFAULT_PAGE_LIMIT)
                except Exception as error:  # noqa: BLE001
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
            outcomes["gaps"].append({"code": "board_post_read_failed", "postId": post_id,
                                     "detail": str(error)[:300]})
            return "read_failed"
        body = (post or {}).get("body")
        fields, problems = parse_patch_summary(body)
        source, reason = validate_candidate(
            fields, branch_prefix=self.integration.get("branchPrefix") or "", git=self.git)
        if reason == "missing_evidence":
            self._append("rejected_missing_evidence", reason=reason, **base)
            outcomes["rejected"] += 1
            return
        if source is None:
            self._append("rejected_invalid_patch_summary",
                         reason=reason or "invalid_fields", problems=problems, **base)
            outcomes["rejected"] += 1
            return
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
            outcomes["rejected"] += 1
            return
        extra = {}
        if isinstance(fields.get("scope"), str) and fields["scope"].strip():
            extra["declaredScope"] = fields["scope"].strip()
        self._append(ENQUEUED_TYPE, sourceBranch=source["branch"],
                     sourceSha=source["sha"], **extra, **base)
        outcomes["enqueued"] += 1
        return "enqueued"

    # -- PR sources (issue #703 AD8) -------------------------------------------------
    #
    # Two feeds produce PR candidates: `pr_source`, an injected callable (the
    # Auto Evolve bridge) returning candidate dicts, and `integration.forgejo`
    # open-PR polling. Both journal the same `patch_summary_enqueued` record
    # shape with `prIndex`/`via` set; publish goes through the hosted PR merge
    # API, never a direct push.

    def _discover_pr_sources(self, outcomes):
        self._discover_hook_prs(outcomes)
        self._discover_pr_pulls(outcomes)

    def _discover_hook_prs(self, outcomes):
        if self._pr_source is None:
            return
        try:
            items = self._pr_source()
        except Exception as error:  # noqa: BLE001 - a source gap stalls, never kills
            outcomes["gaps"].append({"code": "pr_source_failed",
                                     "detail": str(error)[:300]})
            return
        for item in items or []:
            if not isinstance(item, dict):
                continue
            self._enqueue_pr_candidate(item, outcomes, run_id=item.get("runId"),
                                       seq=item.get("seq"),
                                       post_id=item.get("postId"))

    def _discover_pr_pulls(self, outcomes):
        if self._pr_api is None:
            return
        journaled = self._journaled_post_ids()
        pending, _, merged = self._queue()
        pending_shas = {rec.get("sourceSha") for rec in pending}
        queue_depth = len(pending)
        max_depth = int(self.integration.get("maxQueueDepth") or 0)
        for page in range(1, DEFAULT_MAX_PAGES + 1):
            try:
                pulls = self._pr_api.list_open_pulls(
                    page=page, limit=DEFAULT_PAGE_LIMIT)
            except PrApiError as error:
                outcomes["gaps"].append({"code": self._pr_name("poll_failed"),
                                         "detail": str(error)[:300]})
                return
            if not pulls:
                return
            for pull in pulls:
                queue_depth = self._handle_pr_pull(
                    pull, journaled=journaled, pending_shas=pending_shas,
                    merged=merged, queue_depth=queue_depth,
                    max_depth=max_depth, outcomes=outcomes)
            if len(pulls) < DEFAULT_PAGE_LIMIT:
                return

    def _handle_pr_pull(self, pull, *, journaled, pending_shas, merged,
                        queue_depth, max_depth, outcomes):
        provider = self._pr_provider or "pr"
        index = pull.get("index") if isinstance(pull, dict) else None
        if not isinstance(index, int) or isinstance(index, bool):
            self._append("rejected_invalid_patch_summary", reason="malformed_pull",
                         runId=provider, seq=None, postId=None)
            return queue_depth
        base = {"runId": provider, "seq": index, "via": self._pr_name("pr"),
                "prIndex": index, "title": pull.get("title"),
                "prUrl": pull.get("html_url")}
        head = pull.get("head") or {}
        base_ref = (pull.get("base") or {}).get("ref")
        if base_ref != self.integration.get("mainBranch"):
            return queue_depth
        ref = head.get("ref")
        prefix = self.integration.get("branchPrefix") or ""
        if not isinstance(ref, str) or not ref.startswith(prefix):
            return queue_depth
        repo = (head.get("repo") or {}).get("full_name")
        if repo is not None and self._pr_repository() \
                and repo != self._pr_repository():
            self._append(SKIPPED_TYPE, reason="cross_repository_head",
                         sourceBranch=ref, sourceSha=head.get("sha"),
                         postId="%s:pr:%d" % (provider, index), **base)
            return queue_depth
        sha = head.get("sha")
        post_id = "%s:pr:%d:%s" % (provider, index,
                                   sha if isinstance(sha, str) else "invalid")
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
            outcomes["rejected"] += 1
            return queue_depth
        self._append(ENQUEUED_TYPE, sourceBranch=ref, sourceSha=sha,
                     authorDispatchId=None, **base)
        pending_shas.add(sha)
        outcomes["enqueued"] += 1
        return queue_depth + 1

    def _enqueue_pr_candidate(self, item, outcomes, *, run_id=None, seq=None,
                              post_id=None):
        """Journal one PR candidate from `pr_source`; malformed items are skipped."""
        post_id = post_id if isinstance(post_id, str) and post_id else None
        source_sha = item.get("sourceSha")
        source_branch = item.get("sourceBranch")
        pr_index = item.get("prIndex")
        if not post_id or not isinstance(source_sha, str) \
                or not _GIT_SHA.match(source_sha) \
                or not isinstance(source_branch, str) or not source_branch \
                or not isinstance(pr_index, int) or isinstance(pr_index, bool):
            return
        base_ref = item.get("baseRef")
        if base_ref is not None and base_ref != self.integration.get("mainBranch"):
            return
        journaled = self._journaled_post_ids()
        if post_id in journaled:
            return
        pending, _, merged = self._queue()
        pending_shas = {rec.get("sourceSha") for rec in pending}
        if source_sha in merged:
            self._append(SKIPPED_TYPE, reason="source_sha_already_merged",
                         sourceBranch=source_branch, sourceSha=source_sha,
                         postId=post_id, runId=run_id, seq=seq)
            return
        if source_sha in pending_shas:
            self._append(SKIPPED_TYPE, reason="source_sha_pending",
                         sourceBranch=source_branch, sourceSha=source_sha,
                         postId=post_id, runId=run_id, seq=seq)
            return
        max_depth = int(self.integration.get("maxQueueDepth") or 0)
        if max_depth and len(pending) >= max_depth:
            self._append("rejected_queue_full", reason="max_queue_depth",
                         sourceBranch=source_branch, sourceSha=source_sha,
                         postId=post_id, runId=run_id, seq=seq)
            outcomes["rejected"] += 1
            return
        record = {
            "postId": post_id, "runId": run_id, "seq": seq,
            "via": item.get("via") or "auto_evolve_pr",
            "prIndex": pr_index, "sourceBranch": source_branch,
            "sourceSha": source_sha,
            "authorDispatchId": item.get("authorDispatchId"),
        }
        for key in ("prUrl", "declaredScope", "taskKey", "title"):
            if item.get(key) is not None:
                record[key] = item[key]
        self._append(ENQUEUED_TYPE, **record)
        outcomes["enqueued"] += 1

    # -- crash reconciliation (Peer-Source-Sha trailer scan) -------------------------

    def _reconcile(self, root, outcomes):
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
        # Scan both merge and single-parent commits. With a Forgejo API
        # configured, PR head commits carry candidate-controlled messages that
        # could forge a `Peer-Source-Sha` trailer, so below a trailer hit for a
        # PR candidate only counts when the landing commit is a merge commit —
        # the shape the hosted merge produces. Board CAS pushes stay
        # single-parent and keep their trailer proof.
        trailers = _scan_main_trailers(root, ref)
        pending, _, merged = self._queue()
        pending_by_sha = {rec.get("sourceSha"): rec for rec in pending}
        resolved = set()
        for source_sha in sorted(trailers):
            if source_sha in merged:
                continue
            commit_sha = trailers[source_sha]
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
            if self._pr_api is not None and _is_pr_candidate(candidate):
                parents = _git_out(root, "rev-list", "--parents", "-n", "1",
                                   commit_sha).split()
                if len(parents) < 3:
                    outcomes["gaps"].append({"code": "trailer_unverified",
                                             "sourceSha": source_sha,
                                             "commitSha": commit_sha})
                    continue
            self._append(
                "merge_ok", newMainSha=commit_sha, sourceSha=source_sha,
                sourceBranch=candidate.get("sourceBranch"),
                postId=candidate.get("postId"),
                runId=candidate.get("runId"), seq=candidate.get("seq"),
                verifyDurationMs=None, reconciled=True, via="trailer_scan",
                observedAt=self._clock(),
                cumulativeUsageSnapshot=self._usage(),
                **_pr_identity_fields(candidate))
            resolved.add(source_sha)
            outcomes["reconciled"] += 1
        if self._pr_api is not None:
            return self._reconcile_pr_pulls(
                root, outcomes, pending_by_sha, merged, resolved)
        return True

    def _reconcile_pr_pulls(self, root, outcomes, pending_by_sha, merged,
                            resolved):
        """Write `merge_ok` for pending PR candidates the API reports merged.

        Covers the crash window between the hosted merge call and the journal
        write, plus merges whose commit carried no usable trailer: the PR state
        plus the merge-commit parent scan is the proof, never the API alone.
        """
        complete = True
        for source_sha in sorted(pending_by_sha):
            if source_sha in merged or source_sha in resolved:
                continue
            candidate = pending_by_sha[source_sha]
            index = candidate.get("prIndex")
            if not isinstance(index, int) or isinstance(index, bool):
                continue
            try:
                pull = self._pr_api.get_pull(index)
            except PrApiError as error:
                outcomes["gaps"].append({"code": self._pr_name("pr_read_failed"),
                                         "prIndex": index,
                                         "detail": str(error)[:300]})
                complete = False
                continue
            if not _pull_request_merged(pull):
                continue
            commit_sha = _find_merge_commit(root, self._main_ref(), source_sha)
            if commit_sha is None:
                outcomes["gaps"].append({"code": "merge_commit_unresolved",
                                         "sourceSha": source_sha, "prIndex": index})
                complete = False
                continue
            self._append(
                "merge_ok", newMainSha=commit_sha, sourceSha=source_sha,
                sourceBranch=candidate.get("sourceBranch"),
                postId=candidate.get("postId"),
                runId=candidate.get("runId"), seq=candidate.get("seq"),
                verifyDurationMs=None, reconciled=True,
                via=self._pr_name("pr_state"), observedAt=self._clock(),
                cumulativeUsageSnapshot=self._usage(),
                **_pr_identity_fields(candidate))
            resolved.add(source_sha)
            outcomes["reconciled"] += 1
        return complete

    # -- pre-screen & disjoint batching ----------------------------------------------

    def _prescreen(self, root, pending, outcomes):
        """Fetch candidates, verify exact tip SHA & scope policy, return eligible `(cand, files)`."""
        eligible = []
        main_ref = self._main_ref()
        for candidate in pending:
            post_id = candidate.get("postId")
            source_sha = candidate.get("sourceSha")
            source_branch = candidate.get("sourceBranch")
            common = {"postId": post_id, "sourceBranch": source_branch,
                      "sourceSha": source_sha}
            fetched = self._git_remote(root, "fetch", "origin", "refs/heads/" + source_branch)
            if fetched.returncode != 0:
                self._append("merge_fail", stage="fetch", reason="branch_fetch_failed",
                             detail=fetched.stderr.decode("utf-8", "replace").strip()[:300],
                             **common)
                outcomes["failed"] += 1
                continue
            tip = _git_out(root, "rev-parse", "FETCH_HEAD").strip()
            if tip != source_sha:
                self._append("merge_fail", stage="fetch", reason="head_sha_not_branch_tip",
                             branchTip=tip, **common)
                outcomes["failed"] += 1
                continue
            ancestor = _git(root, "merge-base", "--is-ancestor", source_sha, main_ref)
            if ancestor.returncode == 0:
                main_sha = self._main_sha(root)
                self._append("merge_ok", newMainSha=main_sha, **common,
                             verifyDurationMs=None, alreadyMerged=True,
                             cumulativeUsageSnapshot=self._usage())
                outcomes["merged"] += 1
                continue
            if ancestor.returncode != 1:
                self._append("merge_fail", stage="merge_base",
                             reason="ancestor_check_failed", **common)
                outcomes["failed"] += 1
                continue
            try:
                changed_files = _diff_changed_files(root, main_ref, source_sha)
            except RuntimeError as error:
                self._append("merge_fail", stage="prescreen", reason="diff_failed",
                             detail=str(error)[:300], **common)
                outcomes["failed"] += 1
                continue
            ok, reason, violations = check_scope_policy(
                changed_files,
                author_id=candidate.get("authorDispatchId"),
                declared_scope=candidate.get("declaredScope"),
                allowed_scopes=self.allowed_scopes,
                protected_paths=self.protected_paths,
            )
            if not ok:
                self._append("rejected_scope_violation", reason=reason,
                             violations=violations[:64],
                             authorDispatchId=candidate.get("authorDispatchId"),
                             **common)
                outcomes["rejected"] += 1
                continue
            eligible.append((candidate, changed_files))
        return eligible

    @staticmethod
    def _select_disjoint_batch(eligible, max_size):
        """Greedily pick up to `max_size` candidates with mutually disjoint file sets."""
        chosen, remaining, occupied = [], [], set()
        for item in eligible:
            _, files = item
            if len(chosen) < max_size and not (occupied & files):
                chosen.append(item)
                occupied.update(files)
            else:
                remaining.append(item)
        return chosen, remaining

    def _assemble_batch(self, root, base_sha, candidates, *, speculative=False):
        """Sequentially rebase `candidates` onto `base_sha`, stamping `Peer-Source-Sha`.

        After each rebase, re-checks the *effective* rebased diff (`current_tip..new_tip`)
        against scope policy so an upstream rename on `main` cannot redirect an edit into a
        protected or unauthorized path. Returns `bufferedConflicts` and
        `bufferedScopeViolations` (never journaled here so speculative batches produce zero
        journal side effects if invalidated).
        """
        current_tip = base_sha
        applied = []
        buffered_conflicts = []
        buffered_scope_violations = []
        for candidate in candidates:
            source_sha = candidate["sourceSha"]
            self._reset_worktree(root)
            _git_out(root, "checkout", "--detach", "-q", current_tip)
            rebased = _git(root, "rebase", current_tip, source_sha)
            if rebased.returncode != 0:
                unmerged = _git_out(root, "ls-files", "-u")
                conflicts = sorted({line.split("\t", 1)[1] for line in unmerged.splitlines()
                                    if "\t" in line})
                _git(root, "rebase", "--abort")
                self._reset_worktree(root)
                _git_out(root, "checkout", "--detach", "-q", current_tip)
                buffered_conflicts.append({
                    "candidate": candidate,
                    "conflicts": conflicts,
                })
                continue
            new_tip = _rewrite_with_trailer(root, base=current_tip, sha=source_sha)
            effective_files = _diff_changed_files_range(root, current_tip, new_tip)
            ok, reason, violations = check_scope_policy(
                effective_files,
                author_id=candidate.get("authorDispatchId"),
                declared_scope=candidate.get("declaredScope"),
                allowed_scopes=self.allowed_scopes,
                protected_paths=self.protected_paths,
            )
            if not ok:
                self._reset_worktree(root)
                _git_out(root, "checkout", "--detach", "-q", current_tip)
                buffered_scope_violations.append({
                    "candidate": candidate,
                    "reason": reason,
                    "violations": violations[:64],
                })
                continue
            applied.append({"candidate": candidate, "commitSha": new_tip})
            current_tip = new_tip
        return {
            "baseSha": base_sha,
            "tipSha": current_tip,
            "applied": applied,
            "bufferedConflicts": buffered_conflicts,
            "bufferedScopeViolations": buffered_scope_violations,
            "speculative": speculative,
        }

    def _commit_conflicts(self, buffered_conflicts, outcomes):
        for entry in buffered_conflicts:
            cand = entry["candidate"]
            self._append(
                "merge_conflict",
                conflicts=entry["conflicts"],
                postId=cand.get("postId"),
                sourceBranch=cand.get("sourceBranch"),
                sourceSha=cand.get("sourceSha"),
                **_pr_identity_fields(cand),
            )
            outcomes["conflicts"] += 1

    def _commit_scope_violations(self, buffered_violations, outcomes):
        for entry in buffered_violations:
            cand = entry["candidate"]
            self._append(
                "rejected_scope_violation",
                reason=entry["reason"],
                violations=entry["violations"],
                authorDispatchId=cand.get("authorDispatchId"),
                postId=cand.get("postId"),
                sourceBranch=cand.get("sourceBranch"),
                sourceSha=cand.get("sourceSha"),
                **_pr_identity_fields(cand),
            )
            outcomes["rejected"] += 1

    def _commit_assembly_rejections(self, batch, outcomes):
        self._commit_conflicts(batch["bufferedConflicts"], outcomes)
        self._commit_scope_violations(batch["bufferedScopeViolations"], outcomes)

    # -- atomic CAS fast-forward push ------------------------------------------------

    def _push_cas(self, root, *, base_sha, tip_sha):
        """Fast-forward push `tip_sha` to `refs/heads/<main>` pinned atomically to `base_sha`."""
        anc = _git(root, "merge-base", "--is-ancestor", base_sha, tip_sha)
        if anc.returncode != 0:
            return False, "not_fast_forward_descendant"
        main_branch = self.integration["mainBranch"]
        pushed = self._git_remote(
            root, "push",
            "--force-with-lease=refs/heads/%s:%s" % (main_branch, base_sha),
            "origin",
            "%s:refs/heads/%s" % (tip_sha, main_branch),
        )
        if pushed.returncode != 0:
            return False, pushed.stderr.decode("utf-8", "replace").strip()[-300:]
        # Keep local tracking ref in sync immediately.
        _git_out(root, "update-ref", "refs/remotes/origin/" + main_branch, tip_sha)
        return True, None

    def _record_batch_merge_ok(self, batch, verify_result, outcomes):
        duration = _duration_ms(verify_result)
        usage = self._usage()
        batch_len = len(batch["applied"])
        for entry in batch["applied"]:
            cand = entry["candidate"]
            self._append(
                "merge_ok",
                newMainSha=entry["commitSha"],
                batchTipSha=batch["tipSha"],
                batchSize=batch_len,
                postId=cand.get("postId"),
                sourceBranch=cand.get("sourceBranch"),
                sourceSha=cand.get("sourceSha"),
                verifyDurationMs=duration,
                cumulativeUsageSnapshot=usage,
            )
            outcomes["merged"] += 1

    def _record_single_merge_fail(self, candidate, verify_result, outcomes):
        self._append(
            "merge_fail",
            stage="verify",
            reason=verify_result.get("reason") or "verify_failed",
            exitCode=verify_result.get("exitCode"),
            timedOut=bool(verify_result.get("timedOut")),
            verifyDurationMs=_duration_ms(verify_result),
            postId=candidate.get("postId"),
            sourceBranch=candidate.get("sourceBranch"),
            sourceSha=candidate.get("sourceSha"),
        )
        outcomes["failed"] += 1

    # -- O(log K) parallel bisection -------------------------------------------------

    def _verify_commits(self, root, shas):
        pool = self._get_pool()
        self._verify_calls += len(shas)
        if len(shas) == 1:
            return [pool.verify_one(root, shas[0])]
        return pool.verify_many(root, shas)

    def _bisect_candidates(self, root, candidates, outcomes):
        """Isolate bad candidate(s) in `O(log K)` parallel verification rounds.

        Invariant: every commit pushed to `main` was verified at its exact `(base_sha, tip_sha)`.
        After one half lands and advances `main`, its sibling is always rebuilt and re-verified
        on the new `main` before pushing (catching interaction regressions).
        Returns True on normal completion, False if verifier infrastructure exhausted.
        """
        if not candidates:
            return True
        if len(candidates) == 1:
            self._fetch_main(root)
            base_sha = self._main_sha(root)
            batch = self._assemble_batch(root, base_sha, candidates, speculative=False)
            self._commit_assembly_rejections(batch, outcomes)
            if not batch["applied"]:
                return True
            result = self._verify_commits(root, [batch["tipSha"]])[0]
            if result.get("infraError"):
                outcomes["gaps"].append({"code": "verifier_infra_exhausted",
                                         "reason": result.get("reason")})
                return False
            if result["ok"]:
                ok, detail = self._push_cas(root, base_sha=base_sha, tip_sha=batch["tipSha"])
                if not ok:
                    outcomes["gaps"].append({"code": "cas_push_rejected", "detail": detail})
                    return True
                after_push = self._hooks.get("after_push")
                if after_push:
                    after_push(batch)
                self._record_batch_merge_ok(batch, result, outcomes)
            else:
                self._record_single_merge_fail(candidates[0], result, outcomes)
            return True

        self._fetch_main(root)
        base_sha = self._main_sha(root)
        mid = len(candidates) // 2
        left_cands = candidates[:mid]
        right_cands = candidates[mid:]

        left_batch = self._assemble_batch(root, base_sha, left_cands, speculative=False)
        right_batch = self._assemble_batch(root, base_sha, right_cands, speculative=False)
        self._commit_assembly_rejections(left_batch, outcomes)
        self._commit_assembly_rejections(right_batch, outcomes)

        # Verify both halves in parallel against the same `base_sha`.
        to_verify = []
        slots = []
        if left_batch["applied"]:
            to_verify.append(left_batch["tipSha"])
            slots.append("left")
        if right_batch["applied"]:
            to_verify.append(right_batch["tipSha"])
            slots.append("right")
        if not to_verify:
            return True
        results_list = self._verify_commits(root, to_verify)
        results = dict(zip(slots, results_list))

        if any(r.get("infraError") for r in results.values()):
            outcomes["gaps"].append({"code": "verifier_infra_exhausted",
                                     "reason": "no_healthy_verifiers"})
            return False

        left_ok = results.get("left", {}).get("ok", False)
        right_ok = results.get("right", {}).get("ok", False)
        left_applied_cands = [e["candidate"] for e in left_batch["applied"]]
        right_applied_cands = [e["candidate"] for e in right_batch["applied"]]

        if left_ok:
            pushed, detail = self._push_cas(root, base_sha=base_sha,
                                            tip_sha=left_batch["tipSha"])
            if pushed:
                after_push = self._hooks.get("after_push")
                if after_push:
                    after_push(left_batch)
                self._record_batch_merge_ok(left_batch, results["left"], outcomes)
            else:
                outcomes["gaps"].append({"code": "cas_push_rejected", "detail": detail})
                return True
            # `main` advanced to `left_batch["tipSha"]`: ALWAYS rebuild and re-verify `right`
            # on the new `main` before pushing (handles both failing right and interaction bugs).
            if right_applied_cands:
                return self._verify_or_bisect_on_current_main(
                    root, right_applied_cands, outcomes)
            return True

        if right_ok:
            pushed, detail = self._push_cas(root, base_sha=base_sha,
                                            tip_sha=right_batch["tipSha"])
            if pushed:
                after_push = self._hooks.get("after_push")
                if after_push:
                    after_push(right_batch)
                self._record_batch_merge_ok(right_batch, results["right"], outcomes)
            else:
                outcomes["gaps"].append({"code": "cas_push_rejected", "detail": detail})
                return True
            if left_applied_cands:
                return self._bisect_after_known_failure(root, left_applied_cands, outcomes)
            return True

        # Both halves failed: bisect left, then bisect right on the updated main.
        if left_applied_cands:
            if not self._bisect_after_known_failure(root, left_applied_cands, outcomes):
                return False
        if right_applied_cands:
            return self._verify_or_bisect_on_current_main(
                root, right_applied_cands, outcomes)
        return True

    def _bisect_after_known_failure(self, root, candidates, outcomes):
        """Bisect `candidates` that already failed verification (skip redundant whole-group verify)."""
        if len(candidates) == 1:
            # Already failed alone? Re-verify on current main only if main moved, else record fail.
            return self._bisect_candidates(root, candidates, outcomes)
        return self._bisect_candidates(root, candidates, outcomes)

    def _verify_or_bisect_on_current_main(self, root, candidates, outcomes):
        """Rebuild `candidates` on current `origin/<main>`, verify as a batch, bisect if failing."""
        if not candidates:
            return True
        if len(candidates) == 1:
            return self._bisect_candidates(root, candidates, outcomes)
        self._fetch_main(root)
        base_sha = self._main_sha(root)
        batch = self._assemble_batch(root, base_sha, candidates, speculative=False)
        self._commit_assembly_rejections(batch, outcomes)
        if not batch["applied"]:
            return True
        result = self._verify_commits(root, [batch["tipSha"]])[0]
        if result.get("infraError"):
            outcomes["gaps"].append({"code": "verifier_infra_exhausted",
                                     "reason": result.get("reason")})
            return False
        if result["ok"]:
            pushed, detail = self._push_cas(root, base_sha=base_sha, tip_sha=batch["tipSha"])
            if not pushed:
                outcomes["gaps"].append({"code": "cas_push_rejected", "detail": detail})
                return True
            after_push = self._hooks.get("after_push")
            if after_push:
                after_push(batch)
            self._record_batch_merge_ok(batch, result, outcomes)
            return True
        applied_cands = [e["candidate"] for e in batch["applied"]]
        return self._bisect_candidates(root, applied_cands, outcomes)

    # -- PR publish (hosted platform merge, serialized per repo+target ref) ---------

    def _pr_common(self, candidate):
        return {"postId": candidate.get("postId"),
                "runId": candidate.get("runId"),
                "seq": candidate.get("seq"),
                "sourceVia": candidate.get("via"),
                "prIndex": candidate.get("prIndex"),
                "prUrl": candidate.get("prUrl"),
                "sourceBranch": candidate.get("sourceBranch"),
                "sourceSha": candidate.get("sourceSha"),
                "taskKey": candidate.get("taskKey")}

    def _drain_pr_candidates(self, root, outcomes):
        """Publish every pending PR candidate serially; each re-reads `origin/<main>`."""
        pending, _, _ = self._queue()
        for candidate in pending:
            if not _is_pr_candidate(candidate):
                continue
            base_ref = candidate.get("baseRef")
            if base_ref is not None \
                    and base_ref != self.integration.get("mainBranch"):
                continue
            self._publish_pr_candidate(root, candidate, outcomes)

    def _publish_pr_candidate(self, root, candidate, outcomes):
        """Verify one PR candidate against current `main`, then merge via the API.

        The local rebase exists to prove applicability and feed `verifyCommand`;
        nothing is pushed. `merge_ok` additionally requires the landed merge
        commit's tree to equal the verified tip's tree — when that cannot be
        proven the item is a `merge_fail`, never a silent success.
        """
        common = self._pr_common(candidate)
        source_sha = candidate["sourceSha"]
        source_branch = candidate.get("sourceBranch")
        try:
            self._fetch_main(root)
        except RuntimeError as error:
            self._append("merge_fail", stage="fetch", reason="origin_fetch_failed",
                         detail=str(error)[:300], **common)
            outcomes["failed"] += 1
            return
        # Fetch the head branch first: the ancestor check and the rebase both
        # need the source objects locally.
        fetched = self._git_remote(root, "fetch", "origin",
                                   "refs/heads/" + str(source_branch))
        if fetched.returncode != 0:
            self._append("merge_fail", stage="fetch", reason="branch_fetch_failed",
                         detail=fetched.stderr.decode("utf-8", "replace")
                         .strip()[:300], **common)
            outcomes["failed"] += 1
            return
        ancestor = _git(root, "merge-base", "--is-ancestor",
                        source_sha, self._main_ref())
        if ancestor.returncode == 0:
            new_main = _find_merge_commit(root, self._main_ref(), source_sha)
            if new_main is None:
                new_main = self._main_sha(root)
            self._append("merge_ok", newMainSha=new_main, **common,
                         verifyDurationMs=None, alreadyMerged=True,
                         via=self._pr_name("observed"),
                         cumulativeUsageSnapshot=self._usage())
            outcomes["merged"] += 1
            return
        if ancestor.returncode != 1:
            self._append("merge_fail", stage="merge_base",
                         reason="ancestor_check_failed", **common)
            outcomes["failed"] += 1
            return
        tip = _git_out(root, "rev-parse", "FETCH_HEAD").strip()
        if tip != source_sha:
            self._append("merge_fail", stage="fetch",
                         reason="head_sha_not_branch_tip", branchTip=tip,
                         **common)
            outcomes["failed"] += 1
            return
        verified = None
        for _attempt in range(PR_PUBLISH_ATTEMPTS):
            base_sha = self._main_sha(root)
            batch = self._assemble_batch(root, base_sha, [candidate],
                                         speculative=False)
            self._commit_assembly_rejections(batch, outcomes)
            if not batch["applied"]:
                return
            verified_tip = batch["tipSha"]
            verified_tree = _git_out(
                root, "rev-parse", verified_tip + "^{tree}").strip()
            results = self._verify_commits(root, [verified_tip])
            result = results[0]
            if result.get("infraError"):
                outcomes["gaps"].append({"code": "verifier_infra_exhausted",
                                         "reason": result.get("reason")})
                return
            if not result["ok"]:
                self._append(
                    "merge_fail", stage="verify",
                    reason=result.get("reason") or "verify_failed",
                    exitCode=result.get("exitCode"),
                    timedOut=bool(result.get("timedOut")),
                    verifyDurationMs=_duration_ms(result), **common)
                outcomes["failed"] += 1
                return
            verified = (verified_tip, verified_tree, _duration_ms(result))
            try:
                self._fetch_main(root)
            except RuntimeError as error:
                outcomes["gaps"].append({"code": "drain_fetch_failed",
                                         "detail": str(error)[:300]})
                return
            if self._main_sha(root) == base_sha:
                break
        else:
            outcomes["gaps"].append({"code": "pr_baseline_advanced",
                                     "sourceSha": source_sha})
            return
        if verified is None:
            return
        verified_tip, verified_tree, duration = verified
        if self._pr_api is None:
            self._append("merge_fail", stage="publish",
                         reason=self._pr_name("api_unconfigured"), **common)
            outcomes["failed"] += 1
            return
        # Live guard immediately before the hosted merge: a revoked policy or
        # disabled train must stop the write here, not at journal mapping.
        if self._publish_guard is not None:
            refusal = self._publish_guard(candidate)
            if refusal:
                self._append("merge_fail", stage="publish",
                             reason=str(refusal)[:200], **common)
                outcomes["failed"] += 1
                return
        message = "Peer Swarm merge train merge\n\n%s: %s\n" % (
            TRAILER_KEY, source_sha)
        api_merged = False
        api_error = None
        try:
            self._pr_api.merge_pull_request(
                candidate["prIndex"], head_sha=source_sha, message=message)
            api_merged = True
        except PrApiError as error:
            api_error = error
        try:
            self._fetch_main(root)
        except RuntimeError as error:
            self._append("merge_fail", stage="merge", reason="origin_fetch_failed",
                         detail=str(error)[:300], **common)
            outcomes["failed"] += 1
            return
        ancestor = _git(root, "merge-base", "--is-ancestor",
                        source_sha, self._main_ref())
        if ancestor.returncode == 0:
            new_main = _find_merge_commit(root, self._main_ref(), source_sha)
            if new_main is None:
                trailers = _scan_main_trailers(root, self._main_ref(),
                                               merges_only=True)
                new_main = trailers.get(source_sha) or self._main_sha(root)
            landed_tree = _git_out(
                root, "rev-parse", new_main + "^{tree}").strip()
            if landed_tree != verified_tree:
                self._append(
                    "merge_fail", stage="merge",
                    reason="landing_tree_mismatch", newMainSha=new_main,
                    verifiedTree=verified_tree, landedTree=landed_tree,
                    verifyDurationMs=duration, **common)
                outcomes["failed"] += 1
                return
            self._append(
                "merge_ok", newMainSha=new_main, **common,
                verifyDurationMs=duration, batchSize=1,
                alreadyMerged=not api_merged,
                via=self._pr_name("merge") if api_merged
                else self._pr_name("observed"),
                cumulativeUsageSnapshot=self._usage())
            outcomes["merged"] += 1
            return
        if ancestor.returncode != 1:
            self._append("merge_fail", stage="merge",
                         reason="ancestor_check_failed",
                         verifyDurationMs=duration, **common)
            outcomes["failed"] += 1
            return
        if api_merged:
            self._append("merge_fail", stage="merge",
                         reason=self._pr_name("merge_unverified"),
                         verifyDurationMs=duration, **common)
            outcomes["failed"] += 1
            return
        detail = "%s %s" % (api_error.status, api_error.detail) \
            if api_error is not None else "unknown"
        self._append("merge_fail", stage="merge",
                     reason=self._pr_name("merge_rejected"), detail=detail[:300],
                     verifyDurationMs=duration, **common)
        outcomes["failed"] += 1

    # -- main drain cycle (batching + optional speculative pipeline) -----------------

    def _drain(self, root, outcomes):
        max_rounds = max(int(self.integration.get("maxQueueDepth") or 64), 1)
        for _ in range(max_rounds):
            pending, _, _ = self._queue()
            if not pending:
                break
            try:
                self._fetch_main(root)
            except RuntimeError as error:
                outcomes["gaps"].append({"code": "drain_fetch_failed",
                                         "detail": str(error)[:300]})
                break
            # PR candidates publish serially through the hosted merge API; they
            # never enter the disjoint CAS batch. Board candidates below still
            # see the post-merge `origin/<main>` on the next round.
            self._drain_pr_candidates(root, outcomes)
            pending, _, _ = self._queue()
            board_pending = [rec for rec in pending
                             if not _is_pr_candidate(rec)]
            if not board_pending:
                break
            eligible = self._prescreen(root, board_pending, outcomes)
            if not eligible:
                break

            base_sha = self._main_sha(root)
            pool = self._get_pool()
            remaining = eligible
            current_base = base_sha
            max_batches = 1 + self.max_speculative
            active_pairs = []
            on_assembled = self._hooks.get("on_batch_assembled")

            # Assemble Batch 0 and dispatch it to VerifierPool IMMEDIATELY so speculative
            # Batch 1..N assembly overlaps with Batch 0 verification.
            for batch_index in range(max_batches):
                chosen, remaining = self._select_disjoint_batch(remaining, self.batch_size)
                if not chosen:
                    break
                is_spec = batch_index > 0
                assembled = self._assemble_batch(
                    root, current_base, [cand for cand, _ in chosen], speculative=is_spec
                )
                if on_assembled:
                    on_assembled(batch_index, assembled)
                if not is_spec:
                    self._commit_assembly_rejections(assembled, outcomes)
                if not assembled["applied"]:
                    break
                _git_out(root, "update-ref",
                         "refs/peer-train/batch-%d" % batch_index, assembled["tipSha"])
                self._verify_calls += 1
                future = pool.submit_one(root, assembled["tipSha"])
                active_pairs.append((assembled, future))
                self._last_batches.append(_batch_summary(batch_index, assembled))
                current_base = assembled["tipSha"]

            if not active_pairs:
                continue

            # Live observation: publish the in-flight batches + pool slots while
            # verification runs, so a concurrent Center read is not just the
            # previous tick's leftovers.
            self._in_flight = [_batch_summary(index, batch)
                               for index, (batch, _future)
                               in enumerate(active_pairs)]
            self._phase = 'verifying'
            self._write_status(outcomes)

            # Collect results in order: promote speculative batches only when `origin/<main>`
            # matches their exact `baseSha`; otherwise discard tips and buffered records.
            infra_stopped = False
            for idx, (batch, future) in enumerate(active_pairs):
                result = future.result()
                if idx > 0:
                    if self._main_sha(root) != batch["baseSha"]:
                        outcomes["speculativeDiscarded"] += 1
                        # Drain any remaining in-flight speculative futures cleanly.
                        for _, trailing in active_pairs[idx + 1:]:
                            trailing.result()
                            outcomes["speculativeDiscarded"] += 1
                        break
                    self._commit_assembly_rejections(batch, outcomes)
                if result.get("infraError"):
                    outcomes["gaps"].append({"code": "verifier_infra_exhausted",
                                             "reason": result.get("reason")})
                    for _, trailing in active_pairs[idx + 1:]:
                        trailing.result()
                        outcomes["speculativeDiscarded"] += 1
                    infra_stopped = True
                    break
                if result["ok"]:
                    pushed, detail = self._push_cas(
                        root, base_sha=batch["baseSha"], tip_sha=batch["tipSha"]
                    )
                    if not pushed:
                        outcomes["gaps"].append({"code": "cas_push_rejected", "detail": detail})
                        for _, trailing in active_pairs[idx + 1:]:
                            trailing.result()
                            outcomes["speculativeDiscarded"] += 1
                        break
                    after_push = self._hooks.get("after_push")
                    if after_push:
                        after_push(batch)
                    self._record_batch_merge_ok(batch, result, outcomes)
                    if idx > 0:
                        outcomes["speculativePromoted"] += 1
                else:
                    for _, trailing in active_pairs[idx + 1:]:
                        trailing.result()
                        outcomes["speculativeDiscarded"] += 1
                    applied_cands = [e["candidate"] for e in batch["applied"]]
                    if len(applied_cands) == 1:
                        self._record_single_merge_fail(applied_cands[0], result, outcomes)
                    else:
                        if not self._bisect_candidates(root, applied_cands, outcomes):
                            infra_stopped = True
                    break
            self._in_flight = []
            self._phase = 'idle'
            if infra_stopped:
                break

    # -- status + tick ---------------------------------------------------------------

    def _write_status(self, outcomes):
        pending, _, _ = self._queue()
        status = {
            "schemaVersion": 1,
            "kind": "peer_merge_train_status",
            "observedAt": self._clock(),
            "mainBranch": self.integration.get("mainBranch"),
            "remoteUrl": self.integration.get("remoteUrl"),
            "mergeTrain": {
                "batchSize": self.batch_size,
                "maxSpeculativeBatches": self.max_speculative,
                "verifierConcurrency": self.verifier_concurrency,
                "verifyCalls": self._verify_calls,
            },
            "pending": [{"postId": r.get("postId"), "sourceBranch": r.get("sourceBranch"),
                         "sourceSha": r.get("sourceSha"), "seq": r.get("seq")}
                        for r in pending[:32]],
            "pendingCount": len(pending),
            "journalRecords": len(self.journal.read()),
            "paused": bool(self.paused),
            "phase": self._phase,
            "inFlightBatches": [dict(batch) for batch in self._in_flight],
            "lastOutcomes": {k: v for k, v in outcomes.items() if k != "gaps"},
            "gaps": outcomes["gaps"][:16],
        }
        try:
            status["mainSha"] = self._main_sha(self.worktree)
        except Exception:  # noqa: BLE001
            status["mainSha"] = None
        if self._pool is not None:
            try:
                status["verifierPool"] = self._pool.snapshot()
            except Exception:  # noqa: BLE001 - a pool snapshot never fails a tick
                pass
        status["batches"] = [dict(batch) for batch in self._last_batches]
        replace_json(self.state_dir / STATUS_FILE, status)

    def tick(self):
        """One deterministic pass: reconcile, discover, pre-screen, batch, verify/bisect, CAS."""
        self._last_batches = []
        self.paused = (self.state_dir / PAUSE_FILE).is_file()
        self._in_flight = []
        self._phase = 'idle'
        outcomes = {
            "reconciled": 0, "enqueued": 0, "merged": 0, "conflicts": 0,
            "failed": 0, "rejected": 0, "speculativePromoted": 0,
            "speculativeDiscarded": 0, "gaps": [],
        }
        try:
            with directory_lock(self.state_dir, "integrator"):
                self._replenish_owned_pool_if_exhausted()
                root = self._ensure_worktree()
                reconciled = self._reconcile(root, outcomes)
                self._discover(outcomes)
                self._discover_pr_sources(outcomes)
                if reconciled and not self.paused:
                    self._drain(root, outcomes)
                self._write_status(outcomes)
        except LockBusy:
            refuse("peer_integrator_exists", stateDir=str(self.state_dir),
                   reason="another_integrator_holds_the_lock")
        return outcomes


# ---------------------------------------------------------------------------
# standalone center CLI entry point


def _build_parser():
    parser = argparse.ArgumentParser(
        description="Independent Peer Swarm Merge Train scheduler (C2)."
    )
    parser.add_argument("--state-dir", required=True, help="Integrator state directory (0700)")
    parser.add_argument("--plan", required=True, help="Path to validated peer-trial v2 plan JSON")
    parser.add_argument("--scope-policy", required=True,
                        help="Path to validated operator scope policy JSON (allowedScopes/protectedPaths)")
    parser.add_argument("--run-id", action="append", dest="run_ids", required=True,
                        help="Run id whose Board carries patch_summary posts (repeatable)")
    parser.add_argument("--bearer-file", default=None,
                        help="Owner-only file holding the Git remote Bearer token")
    parser.add_argument("--cli", default="orca",
                        help="Orca CLI executable for local_orca BoardClient (default: orca)")
    parser.add_argument("--once", action="store_true", help="Run one tick and exit")
    parser.add_argument("--poll-interval", type=float, default=5.0,
                        help="Seconds between ticks when not using --once (default: 5.0)")
    return parser


def main(argv=None):
    args = _build_parser().parse_args(argv)
    raw_plan = json.loads(Path(args.plan).read_text(encoding="utf-8"))
    validated = plan_module.validate(raw_plan, require_future_deadline=False)
    allowed_scopes, protected_paths = load_scope_policy(args.scope_policy)
    native = NativeClient(args.cli)
    train = MergeTrain(
        args.state_dir, validated, native, args.run_ids,
        bearer_file=args.bearer_file,
        allowed_scopes=allowed_scopes,
        protected_paths=protected_paths,
    )
    try:
        while True:
            result = train.tick()
            print(json.dumps(result, ensure_ascii=False), flush=True)
            if args.once:
                return 0
            time.sleep(max(float(args.poll_interval), 0.1))
    finally:
        train.close()


if __name__ == "__main__":
    raise SystemExit(main())
