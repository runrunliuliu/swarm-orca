"""Typed access to the native lifecycle verbs the Peer Runner is allowed to call.

The Runner is not a second Orca runtime. Every effect goes through the version-matched `orca` CLI
on the execution host, and every call maps one-to-one onto M0 §3's permission table:

* the **scheduler** may start a controller terminal, read native objects, export the Board and
  close/revoke it only through the controller (it is not the Run owner);
* the **controller**, running inside its own controller terminal, is the only party that creates
  the Run, dispatches Workers, stops/releases them and retires the Run;
* no method here fabricates `--from`, copies a launch token, or retries a mutation under another
  verb. A refusal is returned as `NativeRefusal` with the native code; a call whose effect is
  unknown is `NativeOutcomeUnknown`, and callers must treat that as "may exist".

The wire format is the CLI's own `--json` success/error envelope. It is parsed as an envelope, not
as "exit 0 means success": `worker-start` exits 1 for `state != "ready"` while still returning a
structured result, and reading that as a transport failure would lose the dispatch id the Runner
must reconcile.
"""

import json
import os
import stat
import subprocess
from pathlib import Path

from .errors import Refusal, refuse


class NativeRefusal(Refusal):
    """A native verb answered with a typed refusal; nothing effectful happened."""


class NativeOutcomeUnknown(Refusal):
    """The call's effect may have happened (timeout, unparsable answer); never retry as new."""


# Codes whose native meaning is "this did not happen because the owner/identity is gone", as opposed
# to a transient transport failure. The controller records these as an unrecoverable owner loss.
OWNER_LOSS_CODES = frozenset({
    "strict_coordinator_required", "consumer_fenced", "controller_identity_unrecoverable",
    "controller_launch_unsupported", "operator_owner_live", "operator_scope_violation",
})

MAX_DETAIL_BYTES = 4096


def _bounded(text):
    if not isinstance(text, str):
        return ""
    return text[:MAX_DETAIL_BYTES]


class NativeClient:
    """One `orca` CLI identity, one seam for tests, no shell anywhere."""

    def __init__(self, cli, *, runner=None, timeout=120.0, cwd=None, env=None):
        if not isinstance(cli, str) or not cli or "/" in cli or "\\" in cli:
            # Why no separator: `runtime.cli` names an executable on PATH; a path here would let a
            # plan choose a different program than the one the deployment pinned.
            refuse("peer_plan_invalid", field="runtime.cli", reason="executable_name_required")
        self.cli = cli
        self._runner = runner or self._subprocess_runner
        self.timeout = timeout
        self.cwd = cwd
        self.env = env

    # -- transport -------------------------------------------------------------------------

    def _subprocess_runner(self, argv, timeout):
        completed = subprocess.run(
            argv, cwd=self.cwd, env=self.env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=False)
        return completed.returncode, completed.stdout.decode("utf-8", "replace"), \
            completed.stderr.decode("utf-8", "replace")

    def call(self, argv, *, timeout=None):
        """Run one verb and return the `result` payload of its JSON envelope."""
        full = [self.cli] + list(argv)
        if full[-1] != "--json":
            full.append("--json")
        try:
            code, stdout, stderr = self._runner(full, timeout or self.timeout)
        except subprocess.TimeoutExpired:
            raise NativeOutcomeUnknown("peer_native_outcome_unknown", verb=argv[0],
                                       reason="timeout", timeout=timeout or self.timeout)
        except OSError as error:
            raise NativeOutcomeUnknown("peer_native_outcome_unknown", verb=argv[0],
                                       reason="spawn_failed", detail=_bounded(str(error)))
        envelope = _envelope(stdout) or _envelope(stderr)
        if envelope is not None and envelope.get("error"):
            error = envelope["error"]
            details = error.get("data") if isinstance(error.get("data"), dict) else {}
            raise NativeRefusal(error.get("code") or "native_error",
                                message=_bounded(error.get("message")), **details)
        if code != 0:
            # Exit 1 with a result is a structured failure (`worker-start` does this); without one
            # the effect is unknown, not refused.
            if envelope is not None and "result" in envelope:
                return envelope["result"]
            raise NativeOutcomeUnknown("peer_native_outcome_unknown", verb=argv[0],
                                       reason="nonzero_exit", exitCode=code,
                                       stderr=_bounded(stderr))
        if envelope is None or "result" not in envelope:
            raise NativeOutcomeUnknown("peer_native_outcome_unknown", verb=argv[0],
                                       reason="unparsable_result")
        return envelope["result"]

    # -- reads (control plane) -------------------------------------------------------------

    def status(self):
        return self.call(["status", "--json"])

    def worktree_show(self, worktree, *, timeout=None):
        # `timeout` is the caller's remaining budget: a readiness probe must not outlive it via
        # this client's much longer default transport timeout.
        return self.call(["worktree", "show", "--worktree", worktree], timeout=timeout)

    def worktree_identity(self, selector, *, timeout=None):
        """The runtime's verified identity for a selector, or `None` when it is not indexed yet.

        `selector_not_found` is the runtime's answer for a worktree its asynchronous scan has not
        indexed (issue #173), and an unanswered read is not evidence of readiness, so both are
        `None`. Any other refusal is a real answer and is re-raised: an ambiguity must stay an
        ambiguity instead of becoming a retry.

        A result that does not identify the same worktree — empty, missing fields, or an id/path
        that disagrees with itself or with the requested path — is `None` as well, never readiness.
        The returned `id:` selector is the identity callers should address from then on.
        """
        try:
            result = self.worktree_show(selector, timeout=timeout)
        except NativeRefusal as refusal:
            if refusal.code != "selector_not_found":
                raise
            return None
        except NativeOutcomeUnknown:
            return None
        worktree = result.get("worktree") if isinstance(result, dict) else None
        if not isinstance(worktree, dict):
            return None
        worktree_id = worktree.get("id")
        path = worktree.get("path")
        if not isinstance(worktree_id, str) or not isinstance(path, str):
            return None
        repo_id, separator, id_path = worktree_id.partition("::")
        if not separator or not repo_id or not id_path:
            return None
        if not _same_path(id_path, path):
            return None
        declared_repo = worktree.get("repoId")
        if isinstance(declared_repo, str) and declared_repo and declared_repo != repo_id:
            return None
        if selector.startswith("path:") and not _same_path(path, selector[len("path:"):]):
            return None
        return {"id": worktree_id, "path": path, "selector": "id:" + worktree_id}

    def grant_show(self, grant):
        return self.call(["orchestration", "start-grant-show", "--grant", grant])

    def run_show(self, run):
        return self.call(["orchestration", "run-show", "--id", run])

    def worker_show(self, dispatch):
        return self.call(["orchestration", "worker-show", "--dispatch", dispatch])

    def worker_list(self, run):
        return self.call(["orchestration", "worker-list", "--run", run])

    def check_run(self, run, *, ack=None):
        """One non-waiting read of the Run's FIFO delivery, acknowledging the prior batch.

        No `--types`: without `--wait` a type filter does not narrow a consuming check, and the
        returned Delivery is always the whole FIFO batch. The CLI resolves the caller from this
        controller terminal's own identity, which is the Run-owner proof the read requires.
        """
        argv = ["orchestration", "check", "--run", run]
        if ack:
            argv += ["--ack", ack]
        return self.call(argv)

    def board_inspect(self, run, *, cursor=None, limit=None, tag=None, post=None):
        argv = ["orchestration", "board-inspect", "--run", run]
        if cursor is not None:
            argv += ["--cursor", str(cursor)]
        if limit is not None:
            argv += ["--limit", str(limit)]
        if tag is not None:
            argv += ["--tag", tag]
        if post is not None:
            argv += ["--post", post]
        return self.call(argv)

    def board_export(self, run, *, kind, snapshot=None, cursor=None, limit=None):
        argv = ["orchestration", "board-export", "--run", run, "--kind", kind]
        if snapshot:
            argv += ["--snapshot", snapshot]
        if cursor is not None:
            argv += ["--cursor", str(cursor)]
        if limit is not None:
            argv += ["--limit", str(limit)]
        return self.call(argv)

    # -- terminal create (scheduler) -------------------------------------------------------

    def terminal_create_controller(self, *, command, title, worktree):
        return self.call(["terminal", "create", "--controller", "--command", command,
                          "--title", title, "--worktree", worktree])

    def terminal_close(self, terminal):
        result = self.call(["terminal", "close", "--terminal", terminal])
        # The CLI wraps the stop receipt under `close`; callers reason about the verdict
        # (`ptyKilled`), so hand them the receipt and not the envelope key.
        wrapped = (result or {}).get("close")
        return wrapped if isinstance(wrapped, dict) else result

    # -- owner lifecycle (controller only) -------------------------------------------------

    def run_create_granted(self, *, objective, grant):
        return self.call(["orchestration", "run-create", "--objective", objective,
                          "--strict-coordinator", "--grant", grant])

    def worker_start(self, *, prompt, worktree, agent, run, member, title, model=None,
                     effort=None, backend_variant=None):
        # `--comment` is a creation flag: the native CLI refuses it for an existing workspace, which is
        # what a peer trial always targets (the runner provisions the worktree before dispatching).
        # The launch pin is forwarded verbatim: a plan that pins a model but reaches the CLI without
        # `--model` would start the host default and report a launch the plan did not authorize.
        if (effort or backend_variant) and not model:
            refuse("peer_plan_invalid", field="runtime.model", reason="model_required")
        argv = ["orchestration", "worker-start", "--spec", prompt,
                "--worktree", worktree, "--agent", agent, "--run", run,
                "--task-title", title]
        if model:
            argv += ["--model", model]
        if effort:
            argv += ["--effort", effort]
        if backend_variant:
            argv += ["--backend-variant", backend_variant]
        return self.call(argv)

    def worker_stop(self, dispatch):
        return self.call(["orchestration", "worker-stop", "--dispatch", dispatch])

    def worker_release(self, dispatch):
        return self.call(["orchestration", "worker-release", "--dispatch", dispatch])

    def run_retire_strict(self, *, run, generation, decision, accept_residuals=None):
        argv = ["orchestration", "run-retire-strict", "--run", run,
                "--generation", str(generation), "--decision", decision]
        if accept_residuals is not None:
            argv += ["--accept-residuals", accept_residuals]
        return self.call(argv)

    def board_close(self, run):
        return self.call(["orchestration", "board-close", "--run", run])

    def board_revoke_member(self, *, run, dispatch, reason):
        return self.call(["orchestration", "board-revoke-member", "--run", run,
                          "--dispatch", dispatch, "--reason", reason])

    def operator_stop(self, *, run, dispatch, actor, reason):
        return self.call(["orchestration", "operator-stop", "--run", run,
                          "--dispatch", dispatch, "--actor", actor, "--reason", reason])

    def operator_release(self, *, run, dispatch, actor, reason):
        return self.call(["orchestration", "operator-release", "--run", run,
                          "--dispatch", dispatch, "--actor", actor, "--reason", reason])


def _same_path(left, right):
    """Compare two paths as the filesystem spells them; a mismatch is not the same worktree."""
    try:
        return Path(left).resolve() == Path(right).resolve()
    except (OSError, RuntimeError):
        return False


def _envelope(text):
    """The last JSON object in a stream; the CLI prints one envelope, keepalives may precede it."""
    if not text:
        return None
    candidate = text.strip()
    for start in range(len(candidate)):
        if candidate[start] != "{":
            continue
        try:
            value = json.loads(candidate[start:])
        except ValueError:
            continue
        if isinstance(value, dict) and ("ok" in value or "error" in value or "result" in value):
            return value
    return None


def read_bearer(path):
    """Validate the control-plane bearer file without returning or logging its secret.

    The Runner records only a fingerprint. A world-readable bearer is refused: it would be a
    credential path the design's own boundary (§8.2) says must not exist.
    """
    target = Path(path)
    try:
        info = target.stat()
    except OSError:
        refuse("peer_control_plane_invalid", reason="bearer_unreadable", path=str(target))
    if not target.is_file() or info.st_uid != os.getuid():
        refuse("peer_control_plane_invalid", reason="bearer_must_be_owned_regular_file")
    if stat.S_IMODE(info.st_mode) & 0o077:
        refuse("peer_control_plane_invalid", reason="bearer_must_not_be_group_or_world_readable")
    raw = target.read_bytes()
    if not raw.strip():
        refuse("peer_control_plane_invalid", reason="bearer_empty")
    from coordinator_io import digest

    return {"path": str(target), "sha256": digest(raw), "bytes": len(raw)}
