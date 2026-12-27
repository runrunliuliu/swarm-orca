"""Capture immutable trial evidence after quiescence, before release.

Three facts are kept apart on purpose:

* code the Workers produced is **evidence**, not the selected candidate;
* a Board export taken after cutoff and quiescence is final material, while a live one is interim;
* a step that could not finish in its bound records a gap and does not quietly become success.

Every bounded call here (git and Board export) runs behind `call_bounded`: a slow export or a
wedged git process must not postpone the stop/release request. A timed-out call leaves its gap in
the capture manifest and the Runner keeps going. The evaluator's own bundle is bounded by the call
that takes it (`scheduler._capture_evaluator`), because it is one trial-level read rather than a
per-wave one.
"""

import json
import subprocess
import threading
from pathlib import Path

from coordinator_io import canonical, digest, fsync_dir, write_new

from .errors import refuse

DEFAULT_TIMEOUT = 60.0


def call_bounded(function, timeout=DEFAULT_TIMEOUT):
    """Run one blocking step with a bounded wait; return `(value, gap)`.

    A thread cannot be killed, so the point is not resource cleanup: it is that the trial's own
    sequence does not wait for a step that will not answer. The thread is a daemon so an abandoned
    call cannot keep the process alive.
    """
    result = {}

    def target():
        try:
            result["value"] = function()
        except Exception as error:  # noqa: BLE001 - the gap records the failure, callers keep going
            result["error"] = "%s: %s" % (type(error).__name__, error)

    thread = threading.Thread(target=target, daemon=True, name="peer-capture")
    thread.start()
    thread.join(timeout)
    if thread.is_alive():
        return None, {"code": "capture_step_timeout"}
    if "error" in result:
        return None, {"code": "capture_step_failed", "detail": str(result["error"])[:1000]}
    return result.get("value"), None


def _run(argv, cwd):
    completed = subprocess.run(argv, cwd=cwd, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    return completed.returncode, completed.stdout.decode("utf-8", "replace"), \
        completed.stderr.decode("utf-8", "replace")


def git_evidence(worktree, *, git="git", runner=None):
    """Final HEAD, staged/unstaged diff and permitted untracked paths for one worktree."""
    runner = runner or _run

    def call(*args):
        code, stdout, stderr = runner([git] + list(args), worktree)
        if code != 0:
            raise RuntimeError("%s failed: %s" % (args[0], stderr.strip()[:500]))
        return stdout

    head = call("rev-parse", "HEAD").strip()
    status = call("status", "--porcelain=v1")
    diff = call("diff", "--binary", "HEAD")
    untracked = [line[3:] for line in status.splitlines() if line.startswith("?? ")]
    root = Path(worktree).resolve()
    files = []
    for path in untracked:
        target = (Path(worktree) / path).resolve()
        try:
            # `relative_to`, not a string prefix: `/repo/worktree-evil` is not inside `/repo/worktree`.
            target.relative_to(root)
        except ValueError:
            # A symlink out of the worktree is not "a permitted untracked file".
            files.append({"path": path, "sha256": None, "gap": "outside_worktree"})
            continue
        try:
            files.append({"path": path, "sha256": digest(target.read_bytes()),
                          "bytes": target.stat().st_size})
        except OSError as error:
            files.append({"path": path, "sha256": None, "gap": type(error).__name__})
    return {"head": head, "status": status, "diff": diff,
            "diffSha256": digest(diff.encode("utf-8")), "untracked": files}


def reset_worktree(worktree, *, target, remote="origin", git="git", runner=None):
    """Return one reused worktree to the integration branch's remote head.

    `git fetch <remote>` refreshes the remote refs, `git checkout --detach <target>` moves
    HEAD onto the pinned remote head without mutating any branch, and `git clean -ffdx`
    removes untracked and ignored files — the next generation starts from the same bytes
    generation 1 did. A final `status --porcelain` must be empty, so a reset that cannot
    prove cleanliness fails instead of handing a dirty tree to the next Dispatch. Every
    step's exit code is kept in `results` for the journal; nothing is retried here — the
    caller decides freeze vs rotate.
    """
    runner = runner or _run
    root = Path(worktree)
    results = {}

    def call(step, *args):
        code, stdout, stderr = runner([git] + list(args), str(root))
        results[step] = {"exitCode": code, "stderr": stderr.strip()[:500]}
        return code, stdout

    code, _ = call("fetch", "fetch", remote)
    if code != 0:
        return {"ok": False, "step": "fetch", "results": results}
    code, _ = call("checkout", "checkout", "--detach", target)
    if code != 0:
        return {"ok": False, "step": "checkout", "results": results}
    code, _ = call("clean", "clean", "-ffdx")
    if code != 0:
        return {"ok": False, "step": "clean", "results": results}
    code, status = call("status", "status", "--porcelain=v1")
    code_head, head = call("head", "rev-parse", "HEAD")
    clean = code == 0 and not status.strip()
    return {"ok": clean and code_head == 0, "step": None if clean else "status",
            "head": head.strip() if code_head == 0 else None,
            "results": results}


def write_bundle(directory, files):
    """Write `{relative path: bytes}` inside one capture directory and hash what was written."""
    root = Path(directory)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    rows = []
    for relative, payload in sorted(files.items()):
        target = root / relative
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if isinstance(payload, str):
            payload = payload.encode("utf-8")
        if not isinstance(payload, bytes):
            payload = canonical(payload) + b"\n"
        if target.exists():
            # The same capture retried: identical bytes are the same evidence, not a new file.
            if target.is_symlink() or digest(target.read_bytes()) != digest(payload):
                refuse("peer_capture_changed", path=str(target))
        else:
            write_new(target, payload)
        rows.append({"path": relative, "sha256": digest(payload), "bytes": len(payload)})
    manifest = {"schemaVersion": 1, "kind": "peer_trial_capture", "files": rows}
    manifest_path = root / "capture.json"
    payload = canonical(manifest) + b"\n"
    if manifest_path.exists():
        if manifest_path.read_bytes() != payload:
            refuse("peer_capture_changed", path=str(manifest_path))
    else:
        write_new(manifest_path, payload)
    fsync_dir(root)
    return manifest


def board_export(native, run_id, *, timeout=DEFAULT_TIMEOUT, page_limit=200, max_pages=64):
    """Every page of both export kinds, bound to the snapshot the first page minted."""
    pages = {"posts": [], "accesses": []}
    gaps = []
    for kind in ("posts", "accesses"):
        snapshot = None
        cursor = None
        seen = 0
        while seen < max_pages:
            value, gap = call_bounded(
                lambda kind=kind, snapshot=snapshot, cursor=cursor: native.board_export(
                    run_id, kind=kind, snapshot=snapshot, cursor=cursor, limit=page_limit),
                timeout)
            if gap is not None:
                gaps.append(dict(gap, kind=kind))
                break
            snapshot = (value.get("snapshot") or {}).get("ref") or snapshot
            pages[kind].append(value)
            seen += 1
            if not value.get("hasMore"):
                break
            cursor = value.get("nextCursor")
            if cursor is None:
                gaps.append({"code": "board_export_cursor_missing", "kind": kind})
                break
        if seen >= max_pages and pages[kind] and pages[kind][-1].get("hasMore"):
            gaps.append({"code": "board_export_page_bound", "kind": kind, "pages": seen})
    return {"pages": pages, "gaps": gaps,
            "snapshot": (pages["posts"][0].get("snapshot") if pages["posts"] else None),
            "final": True}


def refuse_outside(path, root, *, code="peer_capture_invalid"):
    try:
        Path(path).resolve().relative_to(Path(root).resolve())
    except ValueError:
        refuse(code, path=str(path), root=str(root))
    return Path(path)


def json_bytes(value):
    return (json.dumps(value, indent=2, sort_keys=True) + "\n").encode("utf-8")
