"""Bind remote compute sessions to a Run/Worktree and reclaim them at closeout.

Phase 4 of the compute platform (design: docs/design/compute-platform.md): the
platform layer owns `~/.orca/compute/ownership.json` (session -> owner +
keepAlive + released) and `orca compute list/down` is the live view. This module
is the swarm-side half: it resolves *who the caller is* (worktree, bound Run,
task), finds the live compute sessions that owner still holds, and releases the
ones not marked `keepAlive` — the "no orphan GPU" step of worktree-delivery §5
and Run retirement. `keepAlive` sessions are reported, never released; a session
that cannot be confirmed released makes the command fail so the caller blocks
instead of silently leaking billing.

Everything here is standard library only, like the rest of `swarm/`. The Orca
CLI is invoked through `ORCA_CLI_COMMAND` (default `orca`), the same convention
as `auto_evolve_live_sessions.py`; every subprocess boundary is injectable so
the offline suite never needs a runtime.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

from coordinator_io import canonical, require

LIVE_STATES = ("starting", "running", "stopping")
OWNERSHIP_VERSION = 1
DEFAULT_OWNERSHIP = "~/.orca/compute/ownership.json"


def cli_command():
    return os.environ.get("ORCA_CLI_COMMAND") or "orca"


def _orca_json(args, *, runner=None, timeout=60):
    """Run `orca <args> --json`-style read verbs; return the envelope `result`."""
    argv = [cli_command(), *args, "--json"]
    if runner is not None:
        raw = runner(argv)
    else:
        raw = subprocess.check_output(argv, stderr=subprocess.PIPE, timeout=timeout)
    payload = json.loads(raw)
    require(isinstance(payload, dict) and payload.get("ok") is True
            and "result" in payload, "compute_orca_call_failed")
    return payload["result"]


def _env(name, env=None):
    source = os.environ if env is None else env
    value = source.get(name)
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value or None


def caller_run_id(env=None, *, runner=None):
    """The Run bound to this terminal, or None when the caller has no binding.

    `orchestration run-current` is the same lookup `orca compute up` uses for
    owner auto-injection; both sides must agree on what "the bound Run" means.
    """
    handle = _env("ORCA_TERMINAL_HANDLE", env)
    if not handle:
        return None
    args = ["orchestration", "run-current", "--from", handle]
    try:
        result = _orca_json(args, runner=runner, timeout=30)
    except (ValueError, OSError, subprocess.SubprocessError):
        return None
    run = result.get("run") if isinstance(result, dict) else None
    run_id = run.get("id") if isinstance(run, dict) else None
    return run_id if isinstance(run_id, str) and run_id.strip() else None


def owner_context(env=None, *, runner=None):
    """Resolve {worktreeId, runId, taskId} for the calling terminal.

    Explicit env always wins; the Run falls back to `run-current` so a worker
    that never exported ORCA_RUN_ID still reclaims against its real Run.
    """
    owner = {}
    worktree = _env("ORCA_WORKTREE_ID", env)
    if worktree:
        owner["worktreeId"] = worktree
    run_id = _env("ORCA_RUN_ID", env) or caller_run_id(env, runner=runner)
    if run_id:
        owner["runId"] = run_id
    task = _env("ORCA_TASK_ID", env)
    if task:
        owner["taskId"] = task
    return owner


def _is_record(value):
    return isinstance(value, dict)


def load_ownership(path=None):
    """Read `~/.orca/compute/ownership.json`; fail closed on a corrupt file.

    Mirrors the TS store's rule: a file that cannot be parsed or has an
    unsupported shape is an error, never an empty session set — silently
    dropping records would hide exactly the orphan instances this module exists
    to release.
    """
    target = Path(path).expanduser() if path else Path(
        os.environ.get("ORCA_COMPUTE_OWNERSHIP") or DEFAULT_OWNERSHIP).expanduser()
    if not target.exists():
        return {}
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError(f"ownership_unreadable: {error}") from error
    require(isinstance(data, dict) and data.get("version") == OWNERSHIP_VERSION
            and isinstance(data.get("sessions"), dict), "ownership_shape_invalid")
    sessions = {}
    for key, record in data["sessions"].items():
        require(isinstance(record, dict)
                and isinstance(record.get("sessionId"), str)
                and isinstance(record.get("provider"), str)
                and isinstance(record.get("state"), str),
                "ownership_record_invalid")
        sessions[key] = record
    return sessions


def _owner_of(item):
    owner = item.get("owner") if _is_record(item) else None
    return owner if _is_record(owner) else {}


def worktree_matches(recorded, wanted):
    """Match on the path component, tolerating both selector shapes.

    `ORCA_WORKTREE_ID` is `<worktreeId>::<path>`, delivery selectors are
    `<repoId>::<path>`, and a bare absolute path names the same workspace — the
    path after the last `::` (or the whole value when there is none) is the
    stable identity across all three, mirroring `delivery_archive.lookup`.
    """
    if not (isinstance(recorded, str) and isinstance(wanted, str)):
        return False
    if recorded == wanted:
        return True
    r_path = recorded.rsplit("::", 1)[-1]
    w_path = wanted.rsplit("::", 1)[-1]
    return bool(r_path and w_path
                and os.path.normpath(r_path) == os.path.normpath(w_path))


def owner_matches(owner_fields, wanted):
    """A session matches when every *wanted* criterion equals its owner field.

    Wanted keys with a None/empty value are ignored; a wanted key the session
    owner lacks never matches — reclaiming on partial identity would release
    sessions that merely share a worktree with a different Run's task.
    """
    criteria = {k: v for k, v in wanted.items() if isinstance(v, str) and v.strip()}
    if not criteria:
        return False
    for key, value in criteria.items():
        recorded = owner_fields.get(key)
        if key == "worktreeId":
            if not worktree_matches(recorded, value):
                return False
        elif recorded != value:
            return False
    return True


def is_live(state, released=False):
    """Provider state decides liveness; `released` is the ownership-store flag.

    The TS store treats any `!released` record as active until `down` confirms
    release, so a zombie/error record still counts as a reclaim candidate — the
    provider may already be gone but the ownership row (and its billing audit
    trail) is not cleared until `down` answers.
    """
    if released:
        return False
    return state in LIVE_STATES or state in ("zombie", "error")


def owned_sessions(sessions, owner):
    """Live sessions/records whose owner matches every wanted criterion."""
    out = []
    for item in sessions:
        released = item.get("released") is True
        state = item.get("state")
        if not isinstance(state, str) or not is_live(state, released):
            continue
        if owner_matches(_owner_of(item), owner):
            out.append(item)
    return out


def normalize_record(record):
    """Project an ownership.json record into the session shape `owned_sessions` reads."""
    return {
        "id": record.get("sessionId"),
        "provider": record.get("provider"),
        "providerSessionId": record.get("providerSessionId"),
        "state": record.get("state"),
        "keepAlive": record.get("keepAlive"),
        "released": record.get("released") is True,
        "owner": record.get("owner") or {},
    }


def list_sessions(*, runner=None, provider=None, ownership_path=None):
    """Merge the live `compute list` view with ownership records.

    `compute list` is authoritative for state/keepAlive; ownership.json covers
    sessions the provider no longer lists but never confirmed released. A CLI
    failure degrades to the ownership file alone (still fail-closed on corrupt
    data), never to an empty result.
    """
    merged = {}
    try:
        args = ["compute", "list"]
        if provider:
            args += ["--provider", provider]
        items = _orca_json(args, runner=runner, timeout=60)
        require(isinstance(items, list), "compute_list_shape_invalid")
        for item in items:
            if not _is_record(item) or not isinstance(item.get("id"), str):
                continue
            merged[item["id"]] = dict(item, released=False)
    except (ValueError, OSError, subprocess.SubprocessError):
        pass
    for record in load_ownership(ownership_path).values():
        session_id = record.get("sessionId")
        if not isinstance(session_id, str):
            continue
        existing = merged.get(session_id)
        if existing is None:
            merged[session_id] = normalize_record(record)
        else:
            # Provider view wins on state; ownership still contributes keepAlive
            # and released when the provider does not report them.
            if existing.get("keepAlive") is None and record.get("keepAlive") is not None:
                existing["keepAlive"] = record.get("keepAlive")
            if not existing.get("owner") and record.get("owner"):
                existing["owner"] = record["owner"]
            if record.get("released") is True:
                existing["released"] = True
    return list(merged.values())


def plan_reclaim(sessions, owner):
    """Split owned live sessions into release / keep (keepAlive) buckets."""
    release, keep = [], []
    for item in owned_sessions(sessions, owner):
        (keep if item.get("keepAlive") is True else release).append(item)
    return {"release": release, "keep": keep}


def _down_one(item, *, runner=None):
    """Release one session; returns a per-session result row."""
    session_id = item.get("id") or item.get("sessionId")
    provider = item.get("provider")
    args = ["compute", "down", "--session", str(session_id)]
    if provider:
        args += ["--provider", str(provider)]
    try:
        result = _orca_json(args, runner=runner, timeout=300)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        return {"session": session_id, "released": False,
                "error": f"{type(error).__name__}: {error}"}
    released = isinstance(result, dict) and result.get("released") is True
    return {"session": session_id, "released": released,
            "state": result.get("state") if isinstance(result, dict) else None,
            **({} if released else {"error": "release_unconfirmed"})}


def reclaim(owner, *, runner=None, dry_run=False, sessions=None, ownership_path=None):
    """Release every live session owned by `owner` that is not keepAlive.

    Returns the report dict; `ok` is False while any candidate is not confirmed
    released, so callers (and the exit code) block instead of leaking.
    """
    require(any(isinstance(v, str) and v.strip() for v in owner.values()),
            "reclaim_owner_required")
    if sessions is None:
        sessions = list_sessions(runner=runner, ownership_path=ownership_path)
    plan = plan_reclaim(sessions, owner)
    results = []
    if not dry_run:
        for item in plan["release"]:
            results.append(_down_one(item, runner=runner))
    unreleased = [r for r in results if not r["released"]]
    report = {
        "ok": dry_run or not unreleased,
        "dry_run": dry_run,
        "owner": owner,
        "matched": len(plan["release"]) + len(plan["keep"]),
        "release": [{"session": i.get("id") or i.get("sessionId"),
                     "provider": i.get("provider"), "state": i.get("state")}
                    for i in plan["release"]],
        "keepAlive": [{"session": i.get("id") or i.get("sessionId"),
                       "provider": i.get("provider"), "state": i.get("state")}
                      for i in plan["keep"]],
        "results": results,
        "unreleased": [r["session"] for r in unreleased],
    }
    return report


def _owner_flags(args):
    owner = {}
    if args.run:
        owner["runId"] = args.run
    if args.worktree:
        owner["worktreeId"] = args.worktree
    if args.task:
        owner["taskId"] = args.task
    return owner


def _add_owner_args(parser):
    # Explicit flags narrow the match with AND semantics (see owner_matches);
    # with none given, owner_context() resolves the caller's own Run/Worktree.
    parser.add_argument("--run", help="Swarm Run id (run_...)")
    parser.add_argument("--worktree", help="worktree selector (<id>::<path> or bare path)")
    parser.add_argument("--task", help="Swarm Task id")
    parser.add_argument("--dry-run", action="store_true",
                        help="report the reclaim plan without calling compute down")
    parser.add_argument("--ownership", help="ownership.json path (default: ~/.orca/compute/ownership.json)")


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    ctx = sub.add_parser("context", help="print the resolved caller owner context")

    owned = sub.add_parser("owned", help="list live compute sessions owned by a Run/Worktree/Task")
    _add_owner_args(owned)

    rec = sub.add_parser("reclaim", help="release owned live sessions; keepAlive is exempt")
    _add_owner_args(rec)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        if args.command == "context":
            result = {"ok": True, "owner": owner_context()}
        elif args.command == "owned":
            owner = _owner_flags(args) or owner_context()
            require(any(v.strip() for v in owner.values()), "reclaim_owner_required")
            sessions = list_sessions(ownership_path=args.ownership)
            plan = plan_reclaim(sessions, owner)
            result = {"ok": True, "owner": owner,
                      "matched": len(plan["release"]) + len(plan["keep"]),
                      "release": plan["release"], "keepAlive": plan["keep"]}
        else:
            owner = _owner_flags(args) or owner_context()
            result = reclaim(owner, dry_run=args.dry_run, ownership_path=args.ownership)
            result["ok"] = bool(result["ok"])
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(canonical({"ok": False, "error": str(error)}).decode(), file=sys.stderr)
        return 2
    print(canonical(result).decode())
    if args.command == "reclaim" and not result.get("ok", True):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
