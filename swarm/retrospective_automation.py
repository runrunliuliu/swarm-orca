"""Decide which finished issue to retrospect now, and refuse to pay twice for the same facts.

Why this exists (issue #122): the three stages of the pipeline were already read-only CLIs, but
nothing decided *which* issue an hourly run should look at, and `retrospective_index.py record`
appends a line on every call. A cron job therefore had two bad options — retry into the same
directory (the earlier line's digests stop matching, so a `_verify` recompute turns it `unverified`
and `metrics` compares an issue with itself) or open a new directory every hour (an index row per
hour for one unchanged workspace). Both destroy the outbox they were supposed to feed.

This module is the 甲段 of design §9.3 and nothing else. Per run it answers one question and stops:

| outcome | meaning | exit | writes |
| --- | --- | --- | --- |
| `no-candidate` | no candidate passed the gate; nothing was attempted | 1 | snapshot only |
| `skipped-recorded` | every probed candidate already carries these exact facts | 4 | snapshot only |
| `unavailable` | facts were not produced, or the ops workspace polluted them, or a write failed after the attempt directory existed | 3 | snapshot; an attempt directory only when facts were produced or a write failed |
| `facts-only` | facts written; analysis was not requested (`--facts-only`) | 0 | attempt |
| `needs-analysis` | facts written and new: hand this directory to the analysis agent | 0 | attempt |

Only `needs-analysis` and `facts-only` exit 0, so an Orca automation's `--precheck` is exactly this
selector: a non-zero code means `skipped_precheck`, no session, no model spend. `no-candidate` and
`skipped-recorded` are *different* non-zero codes because "nothing qualifies" and "already done" are
different facts about the hour. "Produced facts" does not imply exit 0: a facts verdict of
`unavailable` writes its evidence into an attempt directory and still exits 3, because a directory a
reader can inspect is not the same thing as a candidate for analysis.

The four rules that decide most of the code below:

* **Three states, never folded into empty.** Every input the caller supplies is recorded as
  `{value, status: resolved|missing|unavailable, source}`. `missing` means the caller did not supply
  it (or the ledger has no such record); `unavailable` means it was supplied but cannot be used as
  given here (a bare path instead of the full selector, another host, not a commit id, not a
  readable timestamp). Neither is ever written as `""` or `0`, and neither silently degrades into
  the other layer: an unusable baseline stops the candidate instead of being passed on as "no
  baseline was given", which would make the facts state something the receipt contradicts.
* **One attempt, one directory, never reused.** `_attempt_directory` creates
  `<archive root>/<issue>-<UTC stamp>/`; a collision gets a `-2` suffix. Reusing a directory is what
  turns a previously registered line into `unverified`, so it must not be possible by accident.
  A directory that has no `attempt.json` (a crash, or a concurrent run) is never deleted and never
  adopted: `_residue` names it in the next result so a partial attempt cannot look like no attempt.
* **Skip writes no attempt.** The skip decision is made from facts built in memory: no directory is
  created and no index line is appended. The candidate snapshot is still rewritten, because it is
  the run's receipt; that single file is the only thing a skipped run touches.
* **A missing baseline is not an unusable one.** An absent `pinnedSha` does not stop the run — the
  facts say `git_coverage: unverified` and the report has to state that, which is the contract #117
  and the skill already share. A `pinnedSha` that is not a commit id does stop it: pretending the
  caller gave nothing would make the facts claim "no --base given" about a baseline that was given.
* **This module does not schedule itself.** No cron, no automation, no RPC, no network: the caller
  does the read-only query (for example `gh issue list --json`) and passes the JSON in. It never
  touches the worktree, never creates or closes an issue, never writes profile state, and never
  applies a finding. Every write lands inside `<archive root>`; `--out` is checked against that root
  because a snapshot destination outside it could overwrite recorded evidence.

Not in scope, on purpose: choosing a model or a budget (`needs-analysis` is only a conclusion, the
`issue-retrospective` skill does the writing), cross-issue aggregation, scoring, and any repair of
Self-contamination (design §9.2.3) is handled by *refusing* to include an ops workspace, never by
guessing which sessions belong to the review: declare it with `--ops-worktree` and the result states
what was actually checked — path containment, and the ancestry it could not follow.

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
#: How many eligible candidates one run may extract facts for before it gives up. Each probe is a
#: facts extraction (seconds, no model spend); the budget bounds an hourly run against a long list
#: of already-recorded issues, and whatever it did not reach is named in `unprobed`.
DEFAULT_MAX_PROBES = 5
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
    seen = set()
    for position, item in enumerate(document):
        require(isinstance(item, dict), f"candidates[{position}] is not a JSON object")
        dispatch = item.get("dispatch")
        require(dispatch is None or isinstance(dispatch, dict),
                f"candidates[{position}].dispatch must be an object of id -> issue")
        issue = _issued(item.get("issue", item.get("number")), position)
        # Two entries for one issue are two different answers to "which worktree, which baseline";
        # picking one would be a guess, so the caller has to say which entry it meant.
        require(issue not in seen, f"candidates[{position}]: issue {issue} is listed twice")
        seen.add(issue)
        entries.append({
            "issue": issue,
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
        # The index stores the full `<repoId>::<path>` form; a bare path was supplied, so this is
        # "given but unusable" — not "not given", which would hide a caller that only needs to add
        # the repo id.
        return _input(selector, UNAVAILABLE_INPUT, "candidates:worktree",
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

    The quiet bound is only as good as the newest record this call could actually read: one record
    whose `stat` fails could be the one still being appended to, so that case is `unavailable`, not
    a smaller silence. A store that exists but cannot be listed is `unavailable` for the same
    reason — "no session was found" is a claim discovery cannot make under an access failure.
    """
    if worktree["status"] != RESOLVED:
        return _input(None, MISSING, "session_store:mtime",
                      detail="no resolved worktree to measure silence for")
    unreadable_stores = sorted(agent for agent, root in roots.items()
                               if agent in agents and isinstance(root, str) and root
                               and os.path.isdir(root) and not os.access(root, os.R_OK | os.X_OK))
    if unreadable_stores:
        return _input(None, UNAVAILABLE_INPUT, "session_store:mtime",
                      detail="session store root cannot be listed: " + ", ".join(unreadable_stores),
                      stores=[])
    try:
        found, discovered = session_retrospective.discover(roots, worktree["path"], agents)
    except OSError as error:
        return _input(None, UNAVAILABLE_INPUT, "session_store:mtime", detail=str(error),
                      stores=[])
    if not found:
        return _input(None, MISSING, "session_store:mtime",
                      detail="no session record is bound to this worktree", stores=discovered)
    moments, unreadable = [], 0
    for _agent, record, _meta in found:
        try:
            moments.append(os.stat(record).st_mtime)
        except OSError:
            unreadable += 1
    if unreadable:
        return _input(None, UNAVAILABLE_INPUT, "session_store:mtime",
                      detail=f"{unreadable} of {len(found)} session record(s) could not be stat-ed, "
                             "so the newest record is unknown",
                      records=len(found), stores=discovered)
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
    if pinned["status"] == UNAVAILABLE_INPUT:
        # Supplied but not a commit id. Passing it on as `base=None` would make the facts state "no
        # --base given" about a baseline the caller did give, so the candidate waits for a fix.
        reasons.append("pinned_sha_unusable")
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
    # `str(issue)` on purpose: `session_retrospective.py --issue 89` passes the same string, and the
    # two entry points must produce identical bytes for identical arguments or the skip digest can
    # never match what an operator produced from the CLI (issue:int vs issue:"89").
    return session_retrospective.build_facts(worktree, issue=str(issue), **options)


def _facts_bytes(facts):
    """The exact bytes `session_retrospective.py --out` writes, so both paths share one digest."""
    return (json.dumps(facts, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")


def _session_workspaces(session):
    values = [session.get("cwd")] + list(session.get("workspace_roots") or [])
    return [os.path.realpath(value) for value in values if isinstance(value, str) and value]


def _contamination(ops, facts=None):
    """What was actually checked about the review session getting into its own facts.

    Three claims, kept apart on purpose:

    * `verified_absent` — **paths only**: no admitted session has a `cwd` or workspace root inside a
      declared ops workspace. A review *subagent* whose own workspace is the candidate worktree can
      only be caught through its parent, so this field never claims more than containment.
    * `ancestry_unverified` — the admitted sessions whose `parent_thread_id` names a session the
      facts do not contain. Their origin is unknown: a child of an ops-workspace session looks
      exactly like a legitimate subagent, so it is named instead of guessed either way.
    * `sessions_without_workspace` — admitted sessions that state no `cwd` and no workspace root.
      Path containment says nothing about them, so while one exists `verified_absent` stays `null`
      ("not certified"), never `true`.

    `facts=None` is the pre-extraction call: it can only report the declared workspaces.
    """
    if not ops:
        return {"ops_workspaces": [], "checked": False, "verified_absent": None,
                "reason": "no --ops-worktree declared, so nothing was excluded or verified"}
    block = {"ops_workspaces": list(ops), "checked": True, "verified_absent": None,
             "ancestry_unverified": [], "sessions_without_workspace": []}
    if facts is None:
        return block
    sessions = [item for item in facts.get("sessions") or [] if isinstance(item, dict)]
    known = {item.get("session_id") for item in sessions if item.get("session_id")}
    offenders, blind = [], []
    for session in sessions:
        workspaces = _session_workspaces(session)
        if not workspaces:
            blind.append({"agent": session.get("agent"),
                          "session_id": session.get("session_id"),
                          "path": session.get("path")})
            continue
        hit = [value for value in workspaces if _within(value, ops)]
        if hit:
            offenders.append({"agent": session.get("agent"),
                              "session_id": session.get("session_id"),
                              "path": session.get("path"), "cwd": session.get("cwd"),
                              "workspace": hit[0]})
    block["sessions_without_workspace"] = blind
    block["ancestry_unverified"] = sorted({item.get("parent_thread_id") for item in sessions
                                            if item.get("parent_thread_id") not in (None, "")
                                            and item.get("parent_thread_id") not in known})
    if offenders:
        block.update(verified_absent=False, sessions=offenders,
                     reason="an admitted session ran inside a declared ops workspace")
    elif blind:
        block["reason"] = ("an admitted session states no workspace, so absence cannot be "
                           "certified even though no path matched")
    else:
        block["verified_absent"] = True
    return block


ATTEMPT_NAME = re.compile(r"(?P<issue>[1-9][0-9]*)-(?P<stamp>[0-9]{8}T[0-9]{6}Z)"
                          r"(?:-(?P<ordinal>[2-9]|[1-9][0-9]+))?")
RESERVED_SNAPSHOT_NAMES = frozenset({CANDIDATES_FILE, FACTS, ATTEMPT_RECORD,
                                     retrospective_index.REPORT, "report.md",
                                     retrospective_index.INDEX, "index.jsonl", "manifest.txt"})


def _residue(root, issues):
    """Attempt directories this issue already has that never got a receipt.

    A crash (or a concurrent run) can leave facts without `attempt.json`. Deleting or adopting it
    would be a guess; naming it lets the next receipt state that the attempt before it did not
    finish, instead of letting a partial run be indistinguishable from no run.
    """
    found = []
    for entry in sorted(root.iterdir()):
        if entry.is_symlink() or not entry.is_dir():
            continue
        match = ATTEMPT_NAME.fullmatch(entry.name)
        if not match or int(match.group("issue")) not in issues:
            continue
        if (entry / ATTEMPT_RECORD).is_file():
            continue
        found.append({"directory": str(entry), "issue": int(match.group("issue")),
                      "has_facts": (entry / FACTS).is_file(),
                      "detail": "attempt directory without " + ATTEMPT_RECORD
                                + " (partial or concurrent attempt); not adopted, not deleted"})
    return found


def _snapshot_target(root, target):
    """The snapshot location, which must stay inside the archive root.

    The default is fine; `--out` is caller input, and an absolute path, `..`, or a symlinked parent
    would let a skip run overwrite recorded evidence (an index, a report, another attempt). Refusing
    anything outside the root, and any reserved file name, is cheaper than trusting the caller.
    """
    if target is None:
        return root / CANDIDATES_FILE
    parent = os.path.realpath(os.path.dirname(os.path.abspath(os.fspath(target))) or os.curdir)
    require(os.path.isdir(parent), f"--out directory is not a directory: {parent}")
    require(_within(parent, [str(root)]), "candidates_destination_outside_archive_root")
    # An attempt directory is evidence; its facts and receipt must not become the snapshot target.
    require(ATTEMPT_NAME.fullmatch(Path(parent).name) is None,
            "candidates_destination_inside_an_attempt_directory")
    location = Path(parent) / Path(os.fspath(target)).name
    require(location.name not in RESERVED_SNAPSHOT_NAMES,
            f"candidates_destination_reserved: {location.name}")
    require(not location.is_dir(), "candidates_destination_is_a_directory")
    return location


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


def _snapshot(result, location):
    """Write the candidate list / decision record; the only file written outside an attempt."""
    body = dict(result, candidates_file=str(location))
    replace_json(location, body)
    return body


def evaluate(entries, *, archive_root, issue=None, quiet_minutes=DEFAULT_QUIET_MINUTES,
             roots=None, agents=session_retrospective.AGENTS, ops_workspaces=(),
             base=None, bindings=None, skip_recorded=False, facts_only=False,
             candidates_target=None, max_probes=DEFAULT_MAX_PROBES, checked_at=None):
    """Return `(result, exit_code)` for one run; writes only inside `<archive root>`."""
    root = root_directory(archive_root)
    target = _snapshot_target(root, candidates_target)
    checked = checked_at or datetime.now(timezone.utc)
    ops = [os.path.realpath(item) for item in ops_workspaces]
    for declared in ops_workspaces:
        # Fail closed: a declared ops workspace that does not exist would make the exclusion and the
        # `verified_absent` claim silently vacuous, which is worse than refusing the run.
        require(os.path.isdir(declared), f"--ops-worktree is not a directory: {declared}")
    require(type(max_probes) is int and max_probes > 0, "--max-probes must be positive")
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
                             "facts_only": facts_only, "issue": issue, "max_probes": max_probes},
              "self_contamination": _contamination(ops),
              "candidates": candidates, "selected": None, "deferred": [],
              "skipped": [], "probed": [], "residue": []}
    eligible = [record for record in candidates if record["eligible"]]
    result["residue"] = _residue(root, {record["issue"] for record in candidates})
    if not eligible:
        result["reason"] = ("no candidate in the list" if not candidates
                            else "no candidate passed the gate")
        return _snapshot(result, target), EXIT_CODES[NO_CANDIDATE]

    # Probe forward instead of always re-testing eligible[0]: a fixed candidate list plus an
    # archived first issue would otherwise answer `skipped-recorded` forever and never reach the
    # fresh candidates behind it. Each probe is one facts extraction (seconds, no model spend), so
    # the budget is a cost bound, and whatever it did not reach is named in `unprobed`.
    chosen, skipped = None, []
    for rank, record in enumerate(eligible):
        if rank >= max_probes:
            break
        result["probed"].append(record["issue"])
        try:
            facts = _facts(record, roots=roots, agents=agents, bindings=bindings,
                           pinned=record["inputs"]["pinned_sha"])
        except (OSError, ValueError) as error:
            result.update(ok=False, outcome=UNAVAILABLE,
                          reason=f"facts_unavailable: issue {record['issue']}: {error}")
            return _snapshot(result, target), EXIT_CODES[UNAVAILABLE]
        contamination = _contamination(ops, facts)
        result["self_contamination"] = contamination
        if contamination["verified_absent"] is False:
            # Nothing is written: a facts file that includes the review's own session would be
            # laundered into every report that reads it.
            result.update(ok=False, outcome=UNAVAILABLE,
                          reason=f"ops_workspace_session_present: issue {record['issue']}: the facts "
                                 "would include the review itself; run the automation in a "
                                 "worktree that is not being reviewed")
            return _snapshot(result, target), EXIT_CODES[UNAVAILABLE]
        raw = _facts_bytes(facts)
        registered = retrospective_index.reports(str(root), issue=record["issue"])
        matching = [row for row in registered["reports"]
                    if (row.get("facts") or {}).get("sha256") == digest(raw)]
        verdict = (facts.get("completeness") or {}).get("verdict")
        entry = {"issue": record["issue"], "state": registered["state"],
                 "matching": len(matching), "answer": registered["answer"],
                 "facts_verdict": verdict}
        if skip_recorded and registered["state"] == retrospective_index.ARCHIVED and matching:
            skipped.append(entry)
            continue
        if skip_recorded and matching:
            # A row that still reads back at these digests is not enough on its own: while any
            # index line is unusable the answer is `unverified`, and an unparsable line cannot be
            # attributed, so it cannot prove the report is archived.
            entry["note"] = ("a matching row exists, but the index does not read back as archived, "
                             "so it cannot prove the report was done")
        chosen = (record, facts, raw, registered, entry)
        break

    result["skipped"] = skipped
    if chosen is None:
        unprobed = [record["issue"] for record in eligible[len(result["probed"]):]]
        result["unprobed"] = unprobed
        result.update(outcome=SKIPPED_RECORDED,
                      reason=(f"{len(skipped)} probed candidate(s) already carry these exact facts"
                              + (f"; {len(unprobed)} eligible candidate(s) not probed "
                                 f"(--max-probes {max_probes})" if unprobed else "")))
        return _snapshot(result, target), EXIT_CODES[SKIPPED_RECORDED]

    record, facts, raw, registered, recorded = chosen
    rank = eligible.index(record)
    result["deferred"] = [item["issue"] for item in eligible[rank + 1:]]
    result["selected"] = {"issue": record["issue"], "position": record["position"],
                          "inputs": record["inputs"]}
    result["recorded"] = recorded
    completeness = facts.get("completeness") or {}
    verdict = completeness.get("verdict")
    result["facts"] = {"verdict": verdict,
                       "sessions": (facts.get("summary_metrics") or {}).get("sessions_count"),
                       "gaps": sorted({gap.get("kind") for gap in completeness.get("gaps") or []
                                       if isinstance(gap, dict) and gap.get("kind")}),
                       "git_coverage": (completeness.get("git_coverage") or {}).get("status")}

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

    directory = None
    try:
        directory = _attempt_directory(root, record["issue"], checked)
        write_new(directory / FACTS, raw)
        attempt = {"schema_version": SCHEMA_VERSION, "kind": "retrospective-automation-attempt",
                   "issue": record["issue"], "outcome": outcome, "reason": reason,
                   "checked_at": result["checked_at"], "archive_root": str(root),
                   "attempt": str(directory.relative_to(root)),
                   "inputs": record["inputs"], "thresholds": result["thresholds"],
                   "self_contamination": result["self_contamination"],
                   "facts": {"name": FACTS, "sha256": digest(raw), "bytes": len(raw),
                             "verdict": verdict},
                   "recorded": recorded}
        write_new(directory / ATTEMPT_RECORD, canonical(attempt) + b"\n")
    except (OSError, ValueError) as error:
        # The attempt directory is already evidence; reporting it as a usage error would hide both
        # the directory and the fact that this run was not a clean one.
        result.update(ok=False, outcome=UNAVAILABLE, partial=True,
                      reason=f"attempt_partial: {error}: the attempt directory is incomplete and "
                             "was not adopted by any receipt")
        if directory is not None:
            result["attempt"] = {"directory": str(directory),
                                 "label": str(directory.relative_to(root)),
                                 "facts": {"name": FACTS, "sha256": digest(raw),
                                           "bytes": len(raw), "verdict": verdict},
                                 "record": None, "partial": True}
        return _snapshot(result, target), EXIT_CODES[UNAVAILABLE]

    result.update(ok=outcome != UNAVAILABLE, outcome=outcome, reason=reason,
                  attempt={"directory": str(directory), "label": str(directory.relative_to(root)),
                           "facts": attempt["facts"],
                           "record": str(directory / ATTEMPT_RECORD), "partial": False})
    return _snapshot(result, target), EXIT_CODES[outcome]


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
    parser.add_argument("--max-probes", type=int, default=DEFAULT_MAX_PROBES,
                        help="how many eligible candidates one run may extract facts for")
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
                                candidates_target=args.out, max_probes=args.max_probes)
    except (ValueError, OSError) as error:
        print(canonical({"ok": False, "error": str(error)}).decode("utf-8"), file=sys.stderr)
        return 2
    print(canonical(result).decode("utf-8"))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
