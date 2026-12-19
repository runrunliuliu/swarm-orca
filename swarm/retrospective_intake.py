"""Read-only intake resolution for the retrospective pipeline (issue #117).

`session_retrospective.py` takes five inputs by hand: the worktree, the session store roots, the
`--base` pinned commit, the issue `closedAt` and the dispatch/task -> issue bindings. This module
answers "where do those come from" without guessing: it reads the ledgers that already recorded
them and reports each input as ``{value, status, source, at}`` with three states that are never
folded into empty:

* ``resolved`` — a ledger or query produced a usable value;
* ``missing`` — no configured source has a record (the ledger has no such task, the issue is open,
  no dispatch evidence names it);
* ``unavailable`` — a source was consulted and failed (unreadable ledger, RPC error or refusal, a
  worktree path that is not on this host, two sources disagreeing).

Sources, all read-only:

* **auto-evolve ledger** (`--ledger-dir`, repeatable): `<state>/ledger/tasks/*/task.json` plus the
  verified event chain. `task.issue` selects the task, the latest `worktree` event gives the
  `<repoId>::<path>` selector, `baseline.sha` gives the pinned commit and `providerIdentity` gives
  the `owner/repo` a `closedAt` query needs. Nothing here is invented: a task without a baseline
  stays `missing`, never `HEAD~1`.
* **delivery archive index** (`--archive-root`, repeatable): `delivery_archive._read_index` rows
  keyed by issue carry the stored worktree selector of the delivery.
* **issue query** (`gh`): `gh issue view <n> --repo <owner/repo> --json closedAt`, injectable so
  tests never touch a real host. The repo comes from `--gh-repo` or the ledger's
  `providerIdentity`; ambiguous identity is `unavailable`, not a coin flip.
* **dispatch evidence** (`--run` / `--dispatch` with `--cli`/`--runtime-id`): `task-list`,
  `worker-list` and `worker-show --dispatch` through a read-only RPC reader. A task or dispatch
  binds to this issue only when the issue references in its evidence are exactly this issue —
  text naming several issues is ambiguous and is reported, not bound.

When several sources name *different* worktrees or baselines the input is `unavailable` with the
candidates listed: picking "the most likely" one is exactly the guess this layer exists to
replace. Nothing here writes a ledger, mutates state, starts work or touches the network beyond
the injected read-only queries.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import auto_evolve_lifecycle
import delivery_archive
import session_retrospective
from session_records import _iso

SCHEMA_VERSION = 1
KIND = "retrospective-intake"
RESOLVED, MISSING, UNAVAILABLE = "resolved", "missing", "unavailable"
COMMIT_ID = re.compile(r"[0-9a-fA-F]{7,40}")
#: Same bound the fleet readers use: a paginated inventory that never ends is a failure, not a loop.
MAX_WORKER_PAGES = 100
RPC_TIMEOUT = 55
GH_TIMEOUT = 30

INPUT_KEYS = ("worktree", "pinned_sha", "closed_at", "dispatch_bindings", "session_roots")


def _input(value, status, source, at, **extra):
    """One three-state input record; `value` is meaningful only when `status` is `resolved`."""
    block = {"value": value, "status": status, "source": source, "at": at}
    block.update(extra)
    return block


def _missing(key, source, at, detail, **extra):
    return _input(None, MISSING, source, at, detail=detail, **extra)


def _checked_at(value):
    if value is None:
        return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    return str(value)


def _issue_ref(value):
    """`89`, `"89"`, `"#89"` and `"owner/repo#89"` name one issue; anything else is a usage error."""
    if type(value) is int and value > 0:
        return value, None
    if isinstance(value, str):
        text = value.strip()
        repo, tail = (None, text)
        if "#" in text:
            repo, _, tail = text.rpartition("#")
            repo = repo.strip() or None
        if tail.isdigit() and int(tail) > 0:
            return int(tail), repo
    raise ValueError(f"issue must be a positive issue number or owner/repo#N, got {value!r}")


def _strings(value):
    """Every string inside a decoded RPC/ledger document, keys included."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for key, item in value.items():
            yield from _strings(key)
            yield from _strings(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _strings(item)


def _refs_of(document):
    """Issue numbers a piece of evidence names, as the same `issue_refs` rule sessions use."""
    return {number for text in _strings(document) for number in session_retrospective.issue_refs(text)}


def _selector(value):
    """`<repoId>::<path>` (or the `id:`-prefixed CLI spelling) -> (selector, path), else None."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if text.startswith("id:"):
        text = text[3:]
    repo, separator, path = text.partition("::")
    if not separator or not repo.strip() or not os.path.isabs(path):
        return None
    return text, path


def _repo_matches(task, hint):
    """Does the task's provider identity name `owner/repo`? Unknown identity cannot confirm."""
    identity = task.get("providerIdentity") if isinstance(task.get("providerIdentity"), dict) else {}
    owner, repo = identity.get("owner"), identity.get("repo")
    if not owner or not repo:
        return False
    return f"{owner}/{repo}".casefold() == hint.casefold()


def _repo_of(task):
    identity = task.get("providerIdentity") if isinstance(task.get("providerIdentity"), dict) else {}
    owner, repo = identity.get("owner"), identity.get("repo")
    return f"{owner}/{repo}" if owner and repo else None


def _event_iso(at):
    """Ledger event `at` is epoch milliseconds; keep it as evidence, never as a guess."""
    if not isinstance(at, (int, float)):
        return None
    try:
        return datetime.fromtimestamp(at / 1000, tz=timezone.utc).isoformat().replace("+00:00", "Z")
    except (OverflowError, OSError, ValueError):
        return None


def _ledger_matches(state_dir, number, repo_hint):
    """Tasks under `<state>/ledger/tasks` that claim this issue, plus what could not be read.

    An unreadable `task.json` cannot be attributed to an issue or to another one, so it is a
    problem the caller reports rather than silently skipping: it might be the matching task.
    """
    tasks_dir = Path(state_dir) / "ledger" / "tasks"
    matches, problems = [], []
    try:
        if not tasks_dir.is_dir():
            return matches, problems
        entries = sorted(tasks_dir.iterdir())
    except OSError as error:
        return matches, [f"{tasks_dir}: {error}"]
    for entry in entries:
        if not entry.is_dir() or entry.is_symlink():
            continue
        task_path = entry / "task.json"
        try:
            task = json.loads(task_path.read_bytes())
        except (OSError, ValueError, UnicodeDecodeError) as error:
            problems.append(f"{task_path}: unreadable ({error})")
            continue
        if not isinstance(task, dict):
            problems.append(f"{task_path}: not a JSON object")
            continue
        try:
            issue = int(task.get("issue"))
        except (TypeError, ValueError):
            continue
        if issue != number:
            continue
        if repo_hint and not _repo_matches(task, repo_hint):
            continue
        events, error = None, None
        try:
            events = auto_evolve_lifecycle._events(entry)
        except Exception as failure:  # LifecycleError or a chain violation: evidence, not crash
            error = getattr(failure, "code", None) or type(failure).__name__
        matches.append({"task_key": entry.name, "task": task, "events": events, "error": error})
    return matches, problems


def _worktree_rows(matches, problems):
    """Latest `worktree` event per matched task -> selector rows; problems stay problems."""
    rows = []
    for match in matches:
        label = f"ledger:{match['task_key']}"
        if match["error"]:
            problems.append(f"{label}: event chain unreadable ({match['error']})")
            continue
        latest = None
        for event in match["events"] or []:
            if event.get("kind") == "worktree" and isinstance(event.get("worktree"), dict):
                latest = event
        if latest is None:
            continue
        worktree = latest["worktree"]
        parsed = _selector(worktree.get("worktreeId") or worktree.get("id"))
        if parsed is None:
            problems.append(f"{label}: worktree record has no full <repoId>::<path> selector")
            continue
        selector, path = parsed
        rows.append({"selector": selector, "path": path or worktree.get("path"),
                     "source": label, "attempt": latest.get("attemptId"),
                     "recorded_at": _event_iso(latest.get("at"))})
    return rows


def _archive_rows(root, number, problems):
    """`kind: "archive"` index rows for this issue -> the stored worktree selector."""
    rows = []
    try:
        index_rows, torn = delivery_archive._read_index(Path(root))
    except (OSError, ValueError) as error:
        problems.append(f"archive:{root}: index unreadable ({error})")
        return rows
    if torn:
        # A torn tail could be this issue's own registration; "no record" is not provable.
        problems.append(f"archive:{root}: index tail is incomplete")
    for row in index_rows:
        if row.get("kind") != "archive" or row.get("issue") != number:
            continue
        parsed = _selector(row.get("worktree"))
        if parsed is None:
            problems.append(f"archive:{root}: row {row.get('name')} has no usable worktree selector")
            continue
        selector, path = parsed
        rows.append({"selector": selector, "path": path, "source": f"archive:{root}",
                     "recorded_at": row.get("created_at")})
    return rows


def _combine_worktree(rows, problems, at):
    """One selector or an honest failure: distinct selectors are a conflict, never a choice."""
    distinct = {row["selector"]: row for row in rows}
    if len(distinct) > 1:
        return _input(None, UNAVAILABLE, "ledger+archive", at,
                      detail="sources name different worktrees; refusing to pick one",
                      candidates=sorted(distinct))
    if len(distinct) == 1:
        row = next(iter(distinct.values()))
        path = row.get("path")
        source = row["source"]
        if not isinstance(path, str) or not os.path.isabs(path):
            return _input(row["selector"], UNAVAILABLE, source, at,
                          detail="the recorded worktree path is not absolute", path=path)
        if not os.path.isdir(path):
            # A worktree on another host is not "missing": the record exists, this host cannot use it.
            return _input(row["selector"], UNAVAILABLE, source, at,
                          detail="the worktree path is not a directory on this host", path=path,
                          recorded_at=row.get("recorded_at"))
        return _input(row["selector"], RESOLVED, row["source"], at,
                      path=os.path.realpath(path),
                      sources=sorted({item["source"] for item in rows}),
                      attempt=row.get("attempt"), recorded_at=row.get("recorded_at"))
    if problems:
        return _input(None, UNAVAILABLE, "ledger+archive", at, detail="; ".join(problems))
    return _missing("worktree", "ledger+archive", at,
                    "no ledger task or archive index names this issue's worktree")


def _combine_pinned(matches, problems, at):
    """The task's recorded baseline; absent stays `missing`, conflicting stays `unavailable`."""
    found = {}
    for match in matches:
        label = f"ledger:{match['task_key']}"
        baseline = match["task"].get("baseline")
        sha = baseline.get("sha") if isinstance(baseline, dict) else None
        if sha is None:
            continue
        if not isinstance(sha, str) or COMMIT_ID.fullmatch(sha.strip()) is None:
            problems.append(f"{label}: baseline.sha is not a hex commit id")
            continue
        found.setdefault(sha.strip().lower(), label)
    if len(found) > 1:
        return _input(None, UNAVAILABLE, "ledger", at,
                      detail="matched tasks record different baselines; refusing to pick one",
                      candidates=sorted(found))
    if len(found) == 1:
        sha, label = next(iter(found.items()))
        return _input(sha, RESOLVED, label, at)
    if problems:
        return _input(None, UNAVAILABLE, "ledger", at, detail="; ".join(problems))
    return _missing("pinned_sha", "ledger", at,
                    "no matched task records a baseline; pass --base explicitly")


def _unique_repo(matches):
    """The one `owner/repo` the matched tasks agree on, or a marker for 'none/ambiguous'."""
    repos = {repo for repo in (_repo_of(match["task"]) for match in matches) if repo}
    if len(repos) == 1:
        return next(iter(repos))
    return None if not repos else "AMBIGUOUS"


def _closed_at(number, repo_hint, matches, gh, at):
    source = "gh:issue.closedAt"
    if gh is None:
        return _missing("closed_at", source, at, "no issue-query channel configured")
    repo = repo_hint or _unique_repo(matches)
    if repo == "AMBIGUOUS":
        return _input(None, UNAVAILABLE, source, at,
                      detail="matched tasks name different repositories; pass --gh-repo")
    if not repo:
        return _missing("closed_at", source, at,
                        "no repository identity in the ledger; pass --gh-repo")
    try:
        document = gh(number, repo)
    except Exception as error:  # transport, auth, missing binary: all "the query failed"
        return _input(None, UNAVAILABLE, f"{source}:{repo}", at, detail=str(error)[:300])
    closed = document.get("closedAt") if isinstance(document, dict) else None
    if closed is None:
        # A successful answer of "no close time" is resolved evidence the issue is still open.
        return _input(None, RESOLVED, f"{source}:{repo}", at,
                      detail="issue is open (closedAt is null)")
    normalised = _iso(closed) if isinstance(closed, str) else None
    if normalised is None:
        return _input(closed, UNAVAILABLE, f"{source}:{repo}", at,
                      detail="closedAt is not a readable ISO timestamp")
    return _input(normalised, RESOLVED, f"{source}:{repo}", at)


def _read_tasks(rpc, run_id):
    document = rpc.read("orchestration", "task-list", "--run", run_id, "--brief")
    tasks = document.get("tasks") if isinstance(document, dict) else None
    if not isinstance(tasks, list):
        raise ValueError("task-list returned no tasks array")
    return tasks


def _read_workers(rpc, run_id):
    workers, cursor, seen = [], None, set()
    for _page in range(MAX_WORKER_PAGES):
        argv = ["orchestration", "worker-list", "--run", run_id, "--include-remote"]
        if cursor:
            argv += ["--cursor", cursor]
        document = rpc.read(*argv)
        rows = document.get("workers") if isinstance(document, dict) else None
        if not isinstance(rows, list):
            raise ValueError("worker-list returned no workers array")
        workers.extend(row for row in rows if isinstance(row, dict))
        paging = document.get("page") if isinstance(document.get("page"), dict) else {}
        if paging.get("hasMore") is not True:
            return workers
        cursor = paging.get("nextCursor")
        if not isinstance(cursor, str) or not cursor or cursor in seen:
            raise ValueError("worker-list pagination did not advance")
        seen.add(cursor)
    raise ValueError(f"worker-list exceeded {MAX_WORKER_PAGES} pages")


def _task_id_of(document):
    """The task id a worker-show receipt states, from the shapes the runtime returns."""
    for candidate in (
            (document.get("dispatch") or {}).get("taskId") if isinstance(document.get("dispatch"), dict) else None,
            (document.get("task") or {}).get("id") if isinstance(document.get("task"), dict) else None,
            (document.get("worker") or {}).get("taskId") if isinstance(document.get("worker"), dict) else None):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return None


def _dispatch_bindings(number, runs, dispatch_ids, rpc, at):
    source = "orchestration:task-list+worker-list+worker-show"
    want = {str(number)}
    if rpc is None:
        if runs or dispatch_ids:
            return _input(None, UNAVAILABLE, source, at,
                          detail="dispatch evidence requested but no RPC channel configured "
                                 "(--cli and --runtime-id)")
        return _missing("dispatch_bindings", source, at,
                        "no dispatch evidence channel configured")
    bindings, errors, ambiguous = {}, [], []
    for run_id in runs:
        try:
            tasks = _read_tasks(rpc, run_id)
        except Exception as error:
            errors.append(f"task-list --run {run_id}: {error}")
            tasks = []
        bound_tasks = set()
        for task in tasks:
            refs = _refs_of(task)
            # Exactly this issue: evidence naming several issues is ambiguous, not a binding.
            if refs == want:
                task_id = task.get("id") or task.get("taskId")
                if isinstance(task_id, str) and task_id.strip():
                    bound_tasks.add(task_id.strip())
                    bindings[task_id.strip()] = str(number)
            elif want & refs:
                ambiguous.append(f"task {task.get('id') or task.get('taskId')}: names other issues too")
        try:
            workers = _read_workers(rpc, run_id)
        except Exception as error:
            errors.append(f"worker-list --run {run_id}: {error}")
            workers = []
        for worker in workers:
            dispatch_id = worker.get("dispatchId")
            task_id = worker.get("taskId")
            refs = _refs_of(worker)
            if isinstance(task_id, str) and task_id.strip() in bound_tasks:
                if isinstance(dispatch_id, str) and dispatch_id.strip():
                    bindings[dispatch_id.strip()] = str(number)
                    bindings[task_id.strip()] = str(number)
            elif refs == want and isinstance(dispatch_id, str) and dispatch_id.strip():
                bindings[dispatch_id.strip()] = str(number)
            elif want & refs:
                ambiguous.append(f"dispatch {dispatch_id}: names other issues too")
    for dispatch_id in dispatch_ids:
        try:
            document = rpc.read("orchestration", "worker-show", "--dispatch", dispatch_id)
        except Exception as error:
            errors.append(f"worker-show --dispatch {dispatch_id}: {error}")
            continue
        refs = _refs_of(document)
        if refs == want:
            bindings[str(dispatch_id)] = str(number)
            task_id = _task_id_of(document)
            if task_id:
                bindings[task_id] = str(number)
        elif want & refs:
            ambiguous.append(f"dispatch {dispatch_id}: names other issues too")
    extra = {}
    if errors:
        extra["errors"] = errors
    if ambiguous:
        extra["ambiguous"] = ambiguous
    if bindings:
        return _input(dict(sorted(bindings.items())), RESOLVED, source, at, **extra)
    if errors:
        return _input(None, UNAVAILABLE, source, at, detail="; ".join(errors), **extra)
    return _missing("dispatch_bindings", source, at,
                    "no dispatch or task evidence names this issue" +
                    (f"; skipped ambiguous: {'; '.join(ambiguous)}" if ambiguous else ""), **extra)


def _roots_input(roots, at):
    return _input(roots, RESOLVED, "session_retrospective:default_roots", at)


def resolve(issue, *, ledger_dirs=(), archive_roots=(), gh=None, gh_repo=None, runs=(),
            dispatch_ids=(), rpc=None, roots=None, checked_at=None):
    """Resolve the five retrospective inputs for `issue`; read-only, never guesses.

    `gh` is a callable `(issue_number, owner/repo) -> dict` (the parsed `closedAt` document);
    `rpc` is any object with `read(*argv) -> dict` for the orchestration read verbs. Both are
    injectable so the offline tests drive success/empty/error/refusal without a live plane.
    """
    number, repo_hint = _issue_ref(issue)
    at = _checked_at(checked_at)
    # An explicit --gh-repo beats the repo named inside an `owner/repo#N` issue reference.
    gh_repo = gh_repo or repo_hint
    matches, ledger_problems = [], []
    for state_dir in ledger_dirs:
        found, problems = _ledger_matches(state_dir, number, gh_repo)
        matches.extend(found)
        ledger_problems.extend(problems)
    worktree_problems = list(ledger_problems)
    rows = _worktree_rows(matches, worktree_problems)
    for root in archive_roots:
        rows.extend(_archive_rows(root, number, worktree_problems))
    pinned_problems = list(ledger_problems)
    inputs = {
        "worktree": _combine_worktree(rows, worktree_problems, at),
        "pinned_sha": _combine_pinned(matches, pinned_problems, at),
        "closed_at": _closed_at(number, gh_repo, matches, gh, at),
        "dispatch_bindings": _dispatch_bindings(number, runs, dispatch_ids, rpc, at),
        "session_roots": _roots_input(roots if roots is not None else session_retrospective.default_roots(), at),
    }
    bindings = inputs["dispatch_bindings"].get("value") or {}
    return {"schema_version": SCHEMA_VERSION, "kind": KIND, "issue": number,
            "issue_ref": repo_hint, "checked_at": at, "inputs": inputs, "bindings": bindings}


def _gh_query(binary):
    """`gh issue view <n> --repo <owner/repo> --json closedAt`, read-only, no shell."""
    def query(number, repo):
        process = subprocess.run(
            [binary, "issue", "view", str(number), "--repo", repo, "--json", "closedAt"],
            capture_output=True, text=True, timeout=GH_TIMEOUT, check=False)
        if process.returncode != 0:
            raise ValueError(f"gh exited {process.returncode}: {(process.stderr or '').strip()[:200]}")
        document = json.loads(process.stdout)
        if not isinstance(document, dict):
            raise ValueError("gh returned a non-object document")
        return document
    return query


class _CliRpc:
    """Read-only orchestration verbs through the pinned Orca CLI; injectable in tests."""

    ALLOWED = (("orchestration", "task-list"), ("orchestration", "worker-list"),
               ("orchestration", "worker-show"))

    def __init__(self, cli, runtime_id, environment=None, *, runner=subprocess.run, env=None):
        self.cli, self.runtime_id, self.environment = cli, runtime_id, environment
        self.runner = runner
        self.env = dict(os.environ if env is None else env)
        if any(self.env.get(key) for key in
               ("ORCA_ENVIRONMENT", "ORCA_PAIRING_CODE", "ORCA_DEV_REPO_ROOT")):
            raise ValueError("routing overrides present; pass --environment explicitly")

    def read(self, *argv):
        if argv[:2] not in self.ALLOWED:
            raise ValueError(f"intake permits read-only commands only, got {argv[:2]}")
        command = [self.cli, *argv, "--json"]
        if self.environment:
            command += ["--environment", self.environment]
        try:
            process = self.runner(command, capture_output=True, text=True,
                                  timeout=RPC_TIMEOUT, env=self.env)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise ValueError(f"native transport unavailable: {error}") from error
        try:
            receipt = json.loads(process.stdout)
        except (TypeError, ValueError) as error:
            raise ValueError("native receipt unreadable") from error
        if not isinstance(receipt, dict) or receipt.get("ok") is not True:
            code = (receipt.get("error") or {}).get("code") if isinstance(receipt, dict) else None
            raise ValueError(f"native read failed: {code or 'native_error'}")
        result = receipt.get("result")
        if not isinstance(result, dict):
            raise ValueError("native result missing")
        meta = receipt.get("_meta") or {}
        if meta.get("runtimeId") is not None and meta["runtimeId"] != self.runtime_id:
            raise ValueError("native runtime mismatch")
        return result


def _roots_arg(items):
    roots = session_retrospective.default_roots()
    for item in items:
        if "=" not in item:
            raise ValueError("--root expects AGENT=PATH")
        agent, value = item.split("=", 1)
        if agent not in session_retrospective.CONTRACTS:
            raise ValueError(f"unsupported agent {agent!r}")
        roots[agent] = value
    return roots


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--issue", required=True,
                        help="issue number, or owner/repo#N")
    parser.add_argument("--ledger-dir", action="append", default=[], metavar="STATE_DIR",
                        help="auto-evolve state dir (repeatable)")
    parser.add_argument("--archive-root", action="append", default=[], metavar="DIR",
                        help="delivery archive root (repeatable)")
    parser.add_argument("--gh-repo", default=None, metavar="OWNER/REPO",
                        help="repository for the closedAt query; default: the ledger's providerIdentity")
    parser.add_argument("--gh", default=None, metavar="PATH",
                        help="gh binary (default: resolved from PATH)")
    parser.add_argument("--run", action="append", default=[], metavar="RUN_ID",
                        help="orchestration run to enumerate for dispatch bindings (repeatable)")
    parser.add_argument("--dispatch", action="append", default=[], metavar="DISPATCH_ID",
                        help="dispatch id to resolve through worker-show (repeatable)")
    parser.add_argument("--cli", default=None, metavar="PATH",
                        help="pinned Orca CLI for --run/--dispatch reads")
    parser.add_argument("--runtime-id", default=None, metavar="ID")
    parser.add_argument("--environment", default=None, metavar="NAME")
    parser.add_argument("--root", action="append", default=[], metavar="AGENT=PATH",
                        help="override a session store root recorded in session_roots (repeatable)")
    parser.add_argument("--out", default=None)
    args = parser.parse_args(argv)
    try:
        gh = None
        if args.gh or shutil.which("gh"):
            gh = _gh_query(args.gh or shutil.which("gh"))
        rpc = _CliRpc(args.cli, args.runtime_id, args.environment) if args.cli and args.runtime_id else None
        roots = _roots_arg(args.root) if args.root else None
        document = resolve(args.issue, ledger_dirs=args.ledger_dir,
                           archive_roots=args.archive_root, gh=gh, gh_repo=args.gh_repo,
                           runs=args.run, dispatch_ids=args.dispatch, rpc=rpc, roots=roots)
    except (ValueError, OSError) as error:
        print(canonical_error(error), file=sys.stderr)
        return 2
    text = json.dumps(document, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
    else:
        sys.stdout.write(text)
    return 0


def canonical_error(error):
    return json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False)


if __name__ == "__main__":
    raise SystemExit(main())
