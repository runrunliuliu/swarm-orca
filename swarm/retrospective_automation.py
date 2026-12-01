"""Decide which finished issue to retrospect now, and refuse to pay twice for the same facts.

Why this exists (issue #122): the three stages of the pipeline were already read-only CLIs, but
nothing decided *which* issue an hourly run should look at, and `retrospective_index.py record`
appends a line on every call. A cron job therefore had two bad options — retry into the same
directory (the earlier line's digests stop matching, so a `_verify` recompute turns it `unverified`
and `metrics` compares an issue with itself) or open a new directory every hour (an index row per
hour for one unchanged workspace). Both destroy the outbox they were supposed to feed.

This module is the 甲段 of design §9.3 and nothing else. Per run it answers one question and stops:

| outcome | meaning | exit |
| --- | --- | --- |
| `no-candidate` | no candidate passed the gate; nothing was written | 1 |
| `skipped-recorded` | a registered report already carries these exact facts | 4 |
| `unavailable` | facts could not be produced (or the ops workspace polluted them) | 3 |
| `facts-only` | facts written; analysis was not requested (`--facts-only`) | 0 |
| `needs-analysis` | facts written and new: hand this directory to the analysis agent | 0 |

Only the two outcomes that produced facts exit 0, so an Orca automation's `--precheck` is exactly
this selector: a non-zero code means `skipped_precheck`, no session, no model spend. `no-candidate`
and `skipped-recorded` are *different* non-zero codes because "nothing qualifies" and "already
done" are different facts about the hour.

The four rules that decide most of the code below:

* **Three states, never folded into empty.** Every input the caller supplies is recorded as
  `{value, status: resolved|missing|unavailable, source}`. `missing` means the caller did not give
  it (or the ledger has no such record); `unavailable` means it was given but cannot be used here
  (another host, not a commit id, not a closed timestamp). Neither is ever written as `""` or `0`,
  and a missing `pinnedSha` does not stop the run — the facts say `git_coverage: unverified` and the
  report has to state that, which is the contract #117 and the skill already share.
* **One attempt, one directory, never reused.** `_attempt_directory` creates
  `<archive root>/<issue>-<UTC stamp>/`; a collision gets a `-2` suffix. Reusing a directory is what
  turns a previously registered line into `unverified`, so it must not be possible by accident.
* **Skip writes nothing.** The skip decision is made from facts built in memory: no directory is
  created, no index line is appended. Only the snapshot of the candidate list is (re)written, which
  is the one artifact design §9.3 allows outside an attempt directory.
* **This module does not schedule itself.** No cron, no automation, no RPC, no network: the caller
  does the read-only query (for example `gh issue list --json`) and passes the JSON in. It never
  touches the worktree, never creates or closes an issue, never writes profile state, and never
  applies a finding.

Not in scope, on purpose: choosing a model or a budget (`needs-analysis` is only a conclusion, the
`issue-retrospective` skill does the writing), cross-issue aggregation, scoring, and any repair of
an index line. Self-contamination (design §9.2.3) is handled by *refusing* to include an ops
workspace, never by guessing which sessions belong to the review: declare it with `--ops-worktree`
and the result states whether absences were actually checked.

Candidate input is one JSON list; each entry is one issue:

```json
[{"issue": 122,
  "closedAt": "2026-12-01T00:00:00Z",
  "worktree": "id:<repoId>::/path/to/worktree",
  "pinnedSha": "0123456789abcdef0123456789abcdef01234567",
  "dispatch": {"<dispatch or task id>": "122"}}]
```

`number` is accepted for `issue` and `base` for `pinnedSha` so a caller can merge `gh issue list
--json number,closedAt,title` output with the three-state feed without renaming keys. Extra keys
(`title`, `url`, ...) are ignored for decisions and echoed only when they are known fields.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

import retrospective_index
import session_retrospective
from coordinator_io import canonical, digest, fsync_dir, parse, replace_json, require, write_new
from delivery_archive import root_directory, stored_worktree
from session_records import _iso

SCHEMA_VERSION = 1
DEFAULT_QUIET_MINUTES = 30
CANDIDATES_FILE = "retrospective-candidates.json"
ATTEMPT_RECORD = "attempt.json"
FACTS = retrospective_index.FACTS

NO_CANDIDATE = "no-candidate"
SKIPPED_RECORDED = "skipped-recorded"
UNAVAILABLE = "unavailable"
FACTS_ONLY = "facts-only"
NEEDS_ANALYSIS = "needs-analysis"

#: `--precheck` treats a non-zero exit as `skipped_precheck`, so only the two outcomes that produced
#: a facts directory may exit 0. `no-candidate` and `skipped-recorded` get distinct codes so a run
#: receipt can tell "nothing qualified" from "already archived".
EXIT_CODES = {NEEDS_ANALYSIS: 0, FACTS_ONLY: 0, NO_CANDIDATE: 1, UNAVAILABLE: 3,
              SKIPPED_RECORDED: 4}

RESOLVED, MISSING, UNAVAILABLE_INPUT = "resolved", "missing", "unavailable"
COMMIT_ID = re.compile(r"[0-9a-fA-F]{7,40}")
NOT_REQUESTED = "not_requested"
OPS_WORKSPACE = "ops_workspace"


def _input(value, status, source, **extra):
    """One three-state input. `value` is the usable value only when `status` is `resolved`."""
    block = {"value": value, "status": status, "source": source}
    block.update(extra)
    return block


def _issued(value, position):
    """The issue number an entry names; `89`, `"89"` and `"acme/repo#89"` are the same issue."""
    if type(value) is int and value > 0:
        return value
    if isinstance(value, str):
        tail = value.strip().rsplit("#", 1)[-1]
        if tail.isdigit() and int(tail) > 0:
            return int(tail)
    raise ValueError(f"candidates[{position}].issue must be a positive issue number, "
                     f"got {value!r}")


def load_candidates(source):
    """Read the caller's candidate list; a malformed document is a usage error, not a key."""
    try:
        raw = sys.stdin.buffer.read() if source == "-" else Path(source).read_bytes()
    except OSError as error:
        raise ValueError(f"candidate list unreadable: {error}") from None
    try:
        document = parse(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as error:
        raise ValueError(f"candidate list is not readable JSON: {error}") from None
    require(isinstance(document, list), "candidate list must be a JSON list of one object per issue")
    entries = []
    for position, item in enumerate(document):
        require(isinstance(item, dict), f"candidates[{position}] is not a JSON object")
        dispatch = item.get("dispatch")
        require(dispatch is None or isinstance(dispatch, dict),
                f"candidates[{position}].dispatch must be an object of id -> issue")
        entries.append({
            "issue": _issued(item.get("issue", item.get("number")), position),
            "closed_at": item.get("closedAt", item.get("closed_at")),
            "worktree": item.get("worktree", item.get("path")),
            "pinned": item.get("pinnedSha", item.get("pinned_sha", item.get("base"))),
            "dispatch": dispatch or {},
            "title": item.get("title") if isinstance(item.get("title"), str) else None,
        })
    return entries


def _closed_input(entry):
    raw = entry["closed_at"]
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return _input(None, MISSING, "candidates:closedAt",
                      detail="the issue is open, or the caller did not state closedAt")
    normalised = _iso(raw)
    if normalised is None:
        return _input(raw, UNAVAILABLE_INPUT, "candidates:closedAt",
                      detail="closedAt is not a readable ISO timestamp")
    return _input(normalised, RESOLVED, "candidates:closedAt")


def _worktree_input(entry):
    raw = entry["worktree"]
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return _input(None, MISSING, "candidates:worktree", detail="no worktree selector given")
    if not isinstance(raw, str):
        return _input(raw, UNAVAILABLE_INPUT, "candidates:worktree",
                      detail="the worktree selector is not a string")
    selector = raw.strip()
    if "::" not in selector:
        # The index stores the full `<repoId>::<path>` form; a bare path would be a row the
        # documented reverse lookup cannot find, so it is an incomplete input, not a match.
        return _input(selector, MISSING, "candidates:worktree",
                      detail="a bare path is not the full id:<repoId>::<path> selector the index "
                             "stores")
    try:
        stored_worktree(selector)
    except ValueError as error:
        return _input(selector, UNAVAILABLE_INPUT, "candidates:worktree", detail=str(error))
    candidate = selector.split("::", 1)[1]
    if not os.path.isabs(candidate):
        return _input(selector, UNAVAILABLE_INPUT, "candidates:worktree",
                      detail="the selector's path is not absolute")
    if not os.path.isdir(candidate):
        # A worktree of another host is not "missing": the bind exists, this host cannot read it.
        return _input(selector, UNAVAILABLE_INPUT, "candidates:worktree",
                      detail="the worktree path is not a directory on this host")
    return _input(selector, RESOLVED, "candidates:worktree", path=os.path.realpath(candidate))


def _pinned_input(entry, base):
    if base is not None:
        return _input(base, RESOLVED, "cli:--base")
    raw = entry["pinned"]
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return _input(None, MISSING, "candidates:pinnedSha",
                      detail="no baseline was supplied, so commit coverage stays unverified")
    if not isinstance(raw, str) or COMMIT_ID.fullmatch(raw.strip()) is None:
        return _input(raw, UNAVAILABLE_INPUT, "candidates:pinnedSha",
                      detail="the baseline is not a hex commit id")
    return _input(raw.strip().lower(), RESOLVED, "candidates:pinnedSha")


def _silence_input(worktree, roots, agents, checked_at):
    """How long the worktree's newest session record has been untouched, from record mtimes.

    `mtime` is the cheap, host-local answer to "is anything still being written here", and it needs
    no parse of the transcript. Which sessions belong to the worktree is not re-decided here:
    `discover` owns that rule, so the gate and the facts cannot disagree about membership.
    """
    if worktree["status"] != RESOLVED:
        return _input(None, MISSING, "session_store:mtime",
                      detail="no resolved worktree to measure silence for")
    try:
        found, discovered = session_retrospective.discover(roots, worktree["path"], agents)
    except OSError as error:
        return _input(None, UNAVAILABLE_INPUT, "session_store:mtime", detail=str(error),
                      stores=[])
    moments = []
    for _agent, record, _meta in found:
        try:
            moments.append(os.stat(record).st_mtime)
        except OSError:
            continue
    if not found:
        return _input(None, MISSING, "session_store:mtime",
                      detail="no session record is bound to this worktree", stores=discovered)
    if not moments:
        return _input(None, UNAVAILABLE_INPUT, "session_store:mtime",
                      detail="session records exist but none could be stat-ed", stores=discovered)
    newest = max(moments)
    silence = max(0.0, round(checked_at.timestamp() - newest, 3))
    return _input(datetime.fromtimestamp(newest, tz=timezone.utc).isoformat().replace("+00:00", "Z"),
                  RESOLVED, "session_store:mtime", records=len(found), silence_seconds=silence,
                  stores=discovered)


def _within(candidate, roots):
    return any(candidate == root or candidate.startswith(root + os.sep) for root in roots)


def _candidate(entry, position, *, roots, agents, ops, quiet_seconds, checked_at, base):
    closed = _closed_input(entry)
    worktree = _worktree_input(entry)
    pinned = _pinned_input(entry, base)
    silence = _silence_input(worktree, roots, agents, checked_at)
    reasons = []
    if closed["status"] == MISSING:
        reasons.append("not_closed")
    elif closed["status"] == UNAVAILABLE_INPUT:
        reasons.append("closed_at_unreadable")
    if worktree["status"] == MISSING:
        reasons.append("worktree_missing")
    elif worktree["status"] == UNAVAILABLE_INPUT:
        reasons.append("worktree_unavailable")
    elif _within(worktree["path"], ops):
        # The review session runs in an ops workspace; if that workspace *is* the worktree being
        # reviewed, its own transcript is inside the facts it reads. Refuse the candidate instead
        # of trying to tell the two apart later.
        reasons.append(OPS_WORKSPACE)
    else:
        # Silence is measured for the resolved worktree only. Without one it is not a separate
        # finding, and reporting it as "no session records" would blame the store for the missing
        # input that actually stopped the candidate.
        if silence["status"] == MISSING:
            reasons.append("no_session_records")
        elif silence["status"] == UNAVAILABLE_INPUT:
            reasons.append("session_store_unreadable")
        elif silence["silence_seconds"] < quiet_seconds:
            reasons.append("not_quiet")
    return {"position": position, "issue": entry["issue"], "title": entry["title"],
            "inputs": {"closed_at": closed, "worktree": worktree, "pinned_sha": pinned,
                       "silence": silence},
            "eligible": not reasons, "reasons": reasons}


def _facts(entry, *, roots, agents, bindings, pinned):
    issue = entry["issue"]
    options = dict(roots=roots, agents=agents,
                   dispatch_bindings=bindings or None,
                   base=pinned["value"] if pinned["status"] == RESOLVED else None,
                   issue_closed_at=(entry["inputs"]["closed_at"]["value"]
                                    if entry["inputs"]["closed_at"]["status"] == RESOLVED else None))
    worktree = entry["inputs"]["worktree"]["path"]
    return session_retrospective.build_facts(worktree, issue=issue, **options)


def _facts_bytes(facts):
    """The exact bytes `session_retrospective.py --out` writes, so both paths share one digest."""
    return (json.dumps(facts, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")


def _session_workspaces(session):
    values = [session.get("cwd")] + list(session.get("workspace_roots") or [])
    return [os.path.realpath(value) for value in values if isinstance(value, str) and value]


def _ops_sessions(facts, ops):
    """Sessions the facts admitted although they ran inside a declared ops workspace."""
    offenders = []
    for session in facts.get("sessions") or []:
        hit = [value for value in _session_workspaces(session) if _within(value, ops)]
        if hit:
            offenders.append({"agent": session.get("agent"),
                              "session_id": session.get("session_id"),
                              "path": session.get("path"), "cwd": session.get("cwd"),
                              "workspace": hit[0]})
    return offenders


def _contamination(ops):
    if not ops:
        return {"ops_workspaces": [], "checked": False, "verified_absent": None,
                "reason": "no --ops-worktree declared, so nothing was excluded or verified"}
    return {"ops_workspaces": list(ops), "checked": True, "verified_absent": None}


def _attempt_directory(root, issue, moment):
    """A fresh attempt directory; a collision gets a suffix rather than a reuse."""
    stamp = moment.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    for suffix in [""] + [f"-{number}" for number in range(2, 100)]:
        target = root / f"{issue}-{stamp}{suffix}"
        try:
            os.mkdir(target, 0o700)
        except FileExistsError:
            continue
        fsync_dir(root)
        return target
    raise ValueError("retrospective_attempt_directory_exhausted")


def _snapshot(result, root, target):
    """Write the candidate list / decision record; the only file written outside an attempt."""
    location = Path(target) if target is not None else root / CANDIDATES_FILE
    body = dict(result, candidates_file=str(location))
    replace_json(location, body)
    return body


def evaluate(entries, *, archive_root, issue=None, quiet_minutes=DEFAULT_QUIET_MINUTES,
             roots=None, agents=session_retrospective.AGENTS, ops_workspaces=(),
             base=None, bindings=None, skip_recorded=False, facts_only=False,
             candidates_target=None, checked_at=None):
    """Return `(result, exit_code)` for one run; writes only inside `<archive root>`."""
    root = root_directory(archive_root)
    checked = checked_at or datetime.now(timezone.utc)
    ops = [os.path.realpath(item) for item in ops_workspaces]
    for declared in ops_workspaces:
        # Fail closed: a declared ops workspace that does not exist would make the exclusion and the
        # `verified_absent` claim silently vacuous, which is worse than refusing the run.
        require(os.path.isdir(declared), f"--ops-worktree is not a directory: {declared}")
    quiet_seconds = quiet_minutes * 60
    roots = dict(roots or session_retrospective.default_roots())
    candidates = []
    for position, entry in enumerate(entries):
        record = _candidate(entry, position, roots=roots, agents=agents, ops=ops,
                            quiet_seconds=quiet_seconds, checked_at=checked, base=base)
        if issue is not None and record["issue"] != issue:
            record["reasons"].append(NOT_REQUESTED)
            record["eligible"] = False
        candidates.append(record)
    result = {"schema_version": SCHEMA_VERSION, "ok": True,
              "checked_at": checked.isoformat().replace("+00:00", "Z"),
              "archive_root": str(root), "outcome": NO_CANDIDATE,
              "thresholds": {"quiet_minutes": quiet_minutes, "skip_recorded": skip_recorded,
                             "facts_only": facts_only, "issue": issue},
              "self_contamination": _contamination(ops),
              "candidates": candidates, "selected": None, "deferred": []}
    eligible = [record for record in candidates if record["eligible"]]
    if not eligible:
        result["reason"] = ("no candidate in the list" if not candidates
                            else "no candidate passed the gate")
        return _snapshot(result, root, candidates_target), EXIT_CODES[NO_CANDIDATE]

    chosen = eligible[0]
    result["selected"] = {"issue": chosen["issue"], "position": chosen["position"],
                          "inputs": chosen["inputs"]}
    result["deferred"] = [record["issue"] for record in eligible[1:]]

    try:
        facts = _facts(chosen, roots=roots, agents=agents, bindings=bindings,
                       pinned=chosen["inputs"]["pinned_sha"])
    except (OSError, ValueError) as error:
        result.update(ok=False, outcome=UNAVAILABLE, reason=f"facts_unavailable: {error}")
        return _snapshot(result, root, candidates_target), EXIT_CODES[UNAVAILABLE]

    offenders = _ops_sessions(facts, ops)
    if offenders:
        # Nothing is written: a facts file that includes the review's own session would be laundered
        # into every report that reads it.
        result["self_contamination"].update(verified_absent=False, sessions=offenders)
        result.update(ok=False, outcome=UNAVAILABLE,
                      reason="ops_workspace_session_present: the facts would include the review "
                             "itself; run the automation in a worktree that is not being reviewed")
        return _snapshot(result, root, candidates_target), EXIT_CODES[UNAVAILABLE]
    if ops:
        result["self_contamination"]["verified_absent"] = True

    raw = _facts_bytes(facts)
    completeness = facts.get("completeness") or {}
    verdict = completeness.get("verdict")
    result["facts"] = {"verdict": verdict,
                       "sessions": (facts.get("summary_metrics") or {}).get("sessions_count"),
                       "gaps": sorted({gap.get("kind") for gap in completeness.get("gaps") or []
                                       if isinstance(gap, dict) and gap.get("kind")}),
                       "git_coverage": (completeness.get("git_coverage") or {}).get("status")}

    registered = retrospective_index.reports(str(root), issue=chosen["issue"])
    matching = [record for record in registered["reports"]
                if (record.get("facts") or {}).get("sha256") == digest(raw)]
    result["recorded"] = {"state": registered["state"], "matching": len(matching),
                          "answer": registered["answer"]}
    if skip_recorded and registered["state"] != retrospective_index.ARCHIVED:
        # A row that still reads back at these digests is not enough on its own: while any index
        # line is unusable the answer is `unverified`, and an unparsable line cannot be attributed,
        # so it cannot prove the report is archived. The run proceeds and the receipt says why.
        if matching:
            result["recorded"]["note"] = ("a matching row exists, but the index does not read "
                                          "back as archived, so it cannot prove it was done")
    elif skip_recorded and matching:
        # Nothing is created and no line is appended: the whole point of the flag is that a repeat
        # run of an unchanged workspace is invisible in the archive.
        result.update(outcome=SKIPPED_RECORDED,
                      reason="a registered report already carries these exact facts")
        return _snapshot(result, root, candidates_target), EXIT_CODES[SKIPPED_RECORDED]

    directory = _attempt_directory(root, chosen["issue"], checked)
    write_new(directory / FACTS, raw)
    if verdict == "unavailable":
        outcome = UNAVAILABLE
        reason = ("the facts verdict is unavailable, so there is nothing to analyse"
                  + (f" ({', '.join(result['facts']['gaps'])})" if result["facts"]["gaps"] else ""))
    elif facts_only:
        outcome = FACTS_ONLY
        reason = "facts written; analysis was not requested (--facts-only)"
    else:
        outcome = NEEDS_ANALYSIS
        reason = "facts written and not yet registered: hand this directory to the analysis agent"
    attempt = {"schema_version": SCHEMA_VERSION, "kind": "retrospective-automation-attempt",
               "issue": chosen["issue"], "outcome": outcome, "reason": reason,
               "checked_at": result["checked_at"], "archive_root": str(root),
               "attempt": str(directory.relative_to(root)),
               "inputs": chosen["inputs"], "thresholds": result["thresholds"],
               "self_contamination": result["self_contamination"],
               "facts": {"name": FACTS, "sha256": digest(raw), "bytes": len(raw),
                         "verdict": verdict},
               "recorded": result["recorded"]}
    write_new(directory / ATTEMPT_RECORD, canonical(attempt) + b"\n")
    result.update(ok=outcome != UNAVAILABLE, outcome=outcome, reason=reason,
                  attempt={"directory": str(directory), "label": str(directory.relative_to(root)),
                           "facts": attempt["facts"],
                           "record": str(directory / ATTEMPT_RECORD)})
    return _snapshot(result, root, candidates_target), EXIT_CODES[outcome]


def _roots(items):
    roots = session_retrospective.default_roots()
    for item in items:
        require("=" in item, "--root expects AGENT=PATH")
        agent, value = item.split("=", 1)
        require(agent in session_retrospective.CONTRACTS,
                f"unsupported agent {agent!r}; children of M1 S1: "
                + ", ".join(session_retrospective.AGENTS))
        roots[agent] = value
    return roots


def _agents(text):
    agents = tuple(item.strip() for item in text.split(",") if item.strip())
    unknown = [agent for agent in agents if agent not in session_retrospective.CONTRACTS]
    require(not unknown, "unsupported agent(s): " + ", ".join(unknown or agents))
    return agents


def _bindings(items):
    bindings = {}
    for item in items:
        key, _, value = item.partition("=")
        require(key.strip() and value.strip(), f"--dispatch-binding expects ID=ISSUE, got {item!r}")
        bindings[key.strip()] = value.strip()
    return bindings


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--candidates", required=True,
                        help="JSON list of candidates, or - for stdin")
    parser.add_argument("--archive-root", required=True, help="archive root (deployment input)")
    parser.add_argument("--issue", type=int, default=None,
                        help="only consider this issue (required with --base)")
    parser.add_argument("--quiet-minutes", type=int, default=DEFAULT_QUIET_MINUTES,
                        help="a worktree must have been silent at least this long (method rule)")
    parser.add_argument("--skip-recorded", action="store_true",
                        help="skip when a registered report already carries these exact facts")
    parser.add_argument("--facts-only", action="store_true",
                        help="write facts and stop; do not ask for an analysis agent")
    parser.add_argument("--ops-worktree", action="append", default=[], metavar="PATH",
                        help="worktree the automation itself runs in (repeatable)")
    parser.add_argument("--root", action="append", default=[], metavar="AGENT=PATH",
                        help="override a store root (repeatable)")
    parser.add_argument("--agents", default=",".join(session_retrospective.AGENTS))
    parser.add_argument("--base", default=None, metavar="SHA",
                        help="baseline for --issue, overriding the candidate's pinnedSha")
    parser.add_argument("--dispatch-binding", action="append", default=[], metavar="ID=ISSUE")
    parser.add_argument("--out", default=None,
                        help=f"where to write the candidate snapshot "
                             f"(default: <archive root>/{CANDIDATES_FILE})")
    args = parser.parse_args(argv)
    try:
        entries = load_candidates(args.candidates)
        require(0 < args.quiet_minutes, "--quiet-minutes must be positive")
        require(args.base is None or args.issue is not None,
                "--base belongs to one issue; pass --issue with it")
        require(args.base is None or COMMIT_ID.fullmatch(args.base.strip()) is not None,
                "--base expects a hex commit id")
        bindings = _bindings(args.dispatch_binding)
        for position, entry in enumerate(entries):
            for key, value in entry["dispatch"].items():
                issue = _issued(value, position)
                bindings.setdefault(str(key), str(issue))
        result, code = evaluate(entries, archive_root=args.archive_root, issue=args.issue,
                                quiet_minutes=args.quiet_minutes, roots=_roots(args.root),
                                agents=_agents(args.agents), ops_workspaces=args.ops_worktree,
                                base=args.base.strip() if args.base else None, bindings=bindings,
                                skip_recorded=args.skip_recorded, facts_only=args.facts_only,
                                candidates_target=args.out)
    except (ValueError, OSError) as error:
        print(canonical({"ok": False, "error": str(error)}).decode("utf-8"), file=sys.stderr)
        return 2
    print(canonical(result).decode("utf-8"))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
