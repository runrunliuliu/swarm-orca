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
| `unavailable` | facts were not produced, the ops workspace polluted them, a write failed after the attempt directory existed (`partial: true`), the facts verdict itself is `unavailable`, or the report index cannot be read | 3 | snapshot; an attempt directory when facts were produced or a write failed |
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
* **New facts, new directory; identical facts, no attempt write.** `_attempt_directory` creates
  `<archive root>/<issue>-<UTC stamp>/`; a collision gets a `-2` suffix. Reusing a directory is what
  turns a previously registered line into `unverified`, so it must not happen by accident — but
  rewriting the same bytes into a fresh directory every hour is pure accumulation, so the digest of
  the pending attempt decides: identical facts reuse it (`reused: true`, `needs-analysis` keeps
  naming it) and nothing is written. A directory that already holds a report, or that any readable
  index row names, is never reused — including a row whose `issue` field is damaged, because it
  still names real evidence — and while the index holds an unparsable line no directory can be
  proven unregistered, so the run refuses (`unavailable`, exit 3) before writing any attempt — the
  snapshot is still rewritten, because it is the run's receipt. Handing a registered directory back
  would invite a second write into it and turn the earlier index row `unverified`; writing a fresh
  attempt every hour would authorize the same analysis repeatedly. A directory whose receipt is missing, unparsable or no longer
  matches its facts (a crash, a truncated write, a concurrent run) is never deleted and never
  adopted: `_residue` names it in the next result, so a partial attempt cannot look like no attempt.
* **Skip writes no attempt.** The skip decision is made from facts built in memory: no directory is
  created and no index line is appended. The candidate snapshot is still rewritten, because it is
  the run's receipt and it carries the probe cursor; that single file is the only thing a skipped
  run touches.
* **Bounded probing still makes progress.** Each probe is a facts extraction; `--max-probes` bounds
  how many one run may do, and the cursor persisted in the snapshot makes the next run start after
  the last probed issue. Without it, a fixed list whose first N entries are archived would answer
  `skipped-recorded` forever and never reach the fresh tail. A probe that fails still moves the
  cursor: one broken worktree must not take the budget every hour, and this run is `unavailable`
  with `failed` naming it, so moving on is not silent.
* **A missing baseline is not an unusable one.** An absent `pinnedSha` does not stop the run — the
  facts say `git_coverage: unverified` and the report has to state that, which is the contract #117
  and the skill already share. A `pinnedSha` that is not a commit id does stop it: pretending the
  caller gave nothing would make the facts claim "no --base given" about a baseline that was given.
* **This module does not schedule itself.** No cron, no automation, no RPC, no network: the caller
  does the read-only query (for example `gh issue list --json`) and passes the JSON in. It never
  touches the worktree, never creates or closes an issue, never writes profile state, and never
  applies a finding. Every write is done relative to a directory handle opened at the start
  (`O_DIRECTORY|O_NOFOLLOW` + `dir_fd=`), so replacing a checked path with a symlink cannot redirect
  it, and the caller cannot redirect the snapshot: the destination is fixed at
  `<archive root>/retrospective-candidates.json`, because a caller-chosen path could overwrite an
  index or a report on a run that was supposed to write nothing.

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
    try:
        found, discovered = session_retrospective.discover(roots, worktree["path"], agents)
    except OSError as error:
        return _input(None, UNAVAILABLE_INPUT, "session_store:mtime", detail=str(error),
                      stores=[])
    problems = [f"{item.get('agent')}: {item.get('error')}" for item in discovered
                if isinstance(item, dict) and item.get("status") == "unreadable"]
    if problems:
        # Discovery reports a directory it could not list. Reading that as "no sessions" would
        # certify silence over records nobody could see, so an unreadable store wins over a
        # readable one in another agent's store.
        return _input(None, UNAVAILABLE_INPUT, "session_store:mtime",
                      detail="session store could not be listed: " + "; ".join(problems),
                      stores=discovered)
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
    # No `inputs=` on purpose: at the `build_facts` boundary the resolved values *are* plain
    # arguments, exactly like the CLI flags an operator would type, so both entry points record
    # the same `argument:*` provenance and produce identical facts bytes for identical inputs.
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
#: Receipt fields a reader relies on. A receipt missing one of these is a fragment, not a receipt.
RECEIPT_FIELDS = ("schema_version", "kind", "issue", "outcome", "checked_at", "attempt", "facts",
                  "inputs", "thresholds", "self_contamination", "recorded")


def _open_dir(path):
    """A handle for `path` opened one component at a time, refusing every symbolic link.

    A validated *pathname* proves nothing about the next syscall: the root, one of its ancestors, or
    an attempt directory can be renamed away and replaced by a symlink between the check and the
    write. `O_NOFOLLOW` only guards the last component, so the whole chain is walked from `/` with
    `dir_fd=` and `O_NOFOLLOW`: whoever renamed an ancestor leaves the open failing (or opening the
    directory that is still there), and a symlink in the chain is refused instead of followed. Every
    create/replace afterwards is relative to this handle, so the binding that was checked is the
    binding that is written to.
    """
    target = os.path.abspath(str(path))
    if target == os.sep:
        return os.open(os.sep, os.O_RDONLY | os.O_DIRECTORY)
    directory_fd = os.open(os.sep, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for component in target.strip(os.sep).split(os.sep):
            next_fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                              dir_fd=directory_fd)
            os.close(directory_fd)
            directory_fd = next_fd
    except BaseException:
        os.close(directory_fd)
        raise
    return directory_fd


def _write_at(directory_fd, name, raw):
    """Create one file inside `directory_fd` with O_EXCL and return its persisted size."""
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600,
                 dir_fd=directory_fd)
    try:
        view = memoryview(raw)
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
        return os.fstat(fd).st_size
    finally:
        os.close(fd)


def _replace_at(directory_fd, name, raw):
    """Publish a complete file atomically inside `directory_fd`; the name is never followed.

    The temporary name carries randomness so a collision is not expected, and cleanup runs only for
    a temporary file this call created: an exclusive-open failure must never delete a file it found.
    """
    temporary = f".{name}.{os.getpid()}.{os.urandom(4).hex()}.tmp"
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600,
                 dir_fd=directory_fd)
    try:
        view = memoryview(raw)
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
    except BaseException:
        os.close(fd)
        try:
            os.unlink(temporary, dir_fd=directory_fd)
        except OSError:
            pass
        raise
    else:
        os.close(fd)
    try:
        os.replace(temporary, name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
    except BaseException:
        try:
            os.unlink(temporary, dir_fd=directory_fd)
        except OSError:
            pass
        raise
    os.fsync(directory_fd)
    return len(raw)


def _attempt_directories(root, issues):
    """Attempt directories for `issues`, oldest first (the UTC stamp sorts as text)."""
    found = []
    for entry in sorted(root.iterdir()):
        if entry.is_symlink() or not entry.is_dir():
            continue
        match = ATTEMPT_NAME.fullmatch(entry.name)
        if match and int(match.group("issue")) in issues:
            found.append((int(match.group("issue")), entry))
    return found


def _receipt(directory):
    """`(body, sizes)` for a usable attempt receipt, or `(None, reason)`.

    `is_file()` is not enough: a truncated receipt from a crash mid-write is still a file, and
    accepting it would keep the directory out of `residue` forever. A receipt has to parse, be an
    attempt receipt for *this* directory, carry every field a reader relies on, name a known
    outcome, and still match the facts digest beside it.
    """
    target = directory / ATTEMPT_RECORD
    if not target.is_file():
        return None, "missing"
    try:
        receipt_raw = target.read_bytes()
        facts_raw = (directory / FACTS).read_bytes()
    except OSError:
        return None, "unreadable"
    try:
        body = parse(receipt_raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None, "unparsable"
    if not isinstance(body, dict) or body.get("kind") != "retrospective-automation-attempt":
        return None, "not_an_attempt_receipt"
    missing = [field for field in RECEIPT_FIELDS if field not in body]
    if missing:
        return None, "incomplete_receipt (" + ", ".join(missing) + ")"
    facts, inputs, thresholds = body.get("facts"), body.get("inputs"), body.get("thresholds")
    if not isinstance(facts, dict) or not isinstance(inputs, dict) or not isinstance(thresholds, dict):
        return None, "malformed_receipt (facts/inputs/thresholds must be objects)"
    outcome = body.get("outcome")
    if not isinstance(facts.get("sha256"), str) or not isinstance(outcome, str) or (
            outcome not in EXIT_CODES):
        # `outcome: []` is unhashable; a membership test would raise instead of naming the damage.
        return None, "malformed_receipt (facts.sha256 or outcome)"
    if body.get("schema_version") != SCHEMA_VERSION or type(body.get("issue")) is not int:
        return None, "malformed_receipt (schema_version or issue)"
    if not isinstance(body.get("checked_at"), str):
        return None, "malformed_receipt (checked_at)"
    if not isinstance(body.get("self_contamination"), dict) or not isinstance(body.get("recorded"), dict):
        return None, "malformed_receipt (self_contamination or recorded)"
    if body.get("attempt") != directory.name:
        return None, "receipt_names_another_directory"
    match = ATTEMPT_NAME.fullmatch(directory.name)
    if match is None or int(match.group("issue")) != body["issue"]:
        return None, "receipt_names_another_issue"
    if digest(facts_raw) != facts["sha256"]:
        return None, "facts_digest_mismatch"
    if facts.get("bytes") != len(facts_raw):
        return None, "facts_size_mismatch"
    return body, {"facts": len(facts_raw), "record": len(receipt_raw)}


def _residue(root, issues):
    """Attempt directories that did not finish, named instead of adopted or deleted."""
    found = []
    for issue, entry in _attempt_directories(root, issues):
        if (entry / retrospective_index.REPORT).is_file():
            continue  # a report directory is not a fragment, whatever its receipt says
        body, problem = _receipt(entry)
        if body is not None:
            continue
        found.append({"directory": str(entry), "issue": issue, "reason": problem,
                      "detail": f"attempt directory has no usable {ATTEMPT_RECORD} ({problem}); "
                                "not adopted, not deleted"})
    return found


def _snapshot_cursor(root):
    """The issue the previous probe ended at, or None when there is no usable snapshot."""
    try:
        body = parse((root / CANDIDATES_FILE).read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError):
        return None
    value = body.get("probe_cursor") if isinstance(body, dict) else None
    return value if type(value) is int else None


def _rotated(records, cursor):
    """Order the eligible list after the last probed issue, so a bounded budget still progresses.

    Without this, a fixed list whose first N entries are archived would probe the same prefix every
    hour and never reach the fresh tail; the cursor is persisted in the snapshot (written by every
    run) instead of in an extra state file.
    """
    records = list(records)
    if cursor is None:
        return records
    for position, record in enumerate(records):
        if record["issue"] == cursor:
            return records[position + 1:] + records[:position + 1]
    return records


def _pending_attempt(root, issue, facts_sha, recorded_directories):
    """An unregistered attempt for this issue that already holds exactly these facts.

    Rewriting identical bytes into a new directory every hour is pure accumulation, so identical
    facts reuse the attempt that carries them. The exclusions keep that from being a
    re-authorization: a directory that already holds a report, and a directory named by *any*
    readable index row — not only a row whose `issue` still matches, because a damaged row that can
    no longer be attributed still names real evidence. An index with an unparsable line never
    reaches here: that run refuses earlier, because then no directory can be proven unregistered.
    """
    for _issue, entry in reversed(_attempt_directories(root, {issue})):
        if str(entry) in recorded_directories or (entry / retrospective_index.REPORT).is_file():
            continue
        body, sizes = _receipt(entry)
        if body is not None and body["facts"]["sha256"] == facts_sha:
            return entry, sizes
    return None, None


def _attempt_directory(root_fd, issue, moment):
    """Create a fresh attempt directory under the pinned root handle.

    Returns `(name, durability_error)`. The name is returned even when the parent fsync fails: the
    directory exists, so the caller must record it rather than report "no directory".
    """
    stamp = moment.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    for suffix in [""] + [f"-{number}" for number in range(2, 100)]:
        name = f"{issue}-{stamp}{suffix}"
        try:
            os.mkdir(name, 0o700, dir_fd=root_fd)
        except FileExistsError:
            continue
        try:
            os.fsync(root_fd)
        except OSError as error:
            return name, str(error)
        return name, None
    raise ValueError("retrospective_attempt_directory_exhausted")


def _finish(result, root, root_fd, code):
    """Write the snapshot and return `(result, exit_code)`; a failed snapshot is a stated gap.

    The snapshot is the run's durable receipt, not the only one: stdout carries the decision either
    way. A failed snapshot therefore keeps the outcome and its exit code, clears `ok` and names the
    gap; the usage-error path would print nothing and hide the attempt already on disk.
    """
    target = root / CANDIDATES_FILE
    try:
        _replace_at(root_fd, CANDIDATES_FILE, canonical(dict(result, candidates_file=str(target)))
                    + b"\n")
    except (OSError, ValueError) as error:
        return dict(result, ok=False, candidates_file=str(target),
                    snapshot={"written": False, "path": str(target), "error": str(error)}), code
    return dict(result, candidates_file=str(target)), code


def _failed(result, root, root_fd, record, reason, order=()):
    """A candidate whose probe failed: named, `unavailable`, and the cursor moves past it.

    The cursor advances on purpose. Staying put would let one broken worktree take the budget every
    hour and hide every candidate behind it; the failure is still loud — this run exits 3 and
    `failed` names the issue — so advancing is not silently skipping. The candidates this run never
    reached are named in `unprobed`, the same as on the other return paths.
    """
    result["failed"].append(record["issue"])
    result["probe_cursor"] = record["issue"]
    result["unprobed"] = [item["issue"] for item in order[len(result["probed"]):]]
    result.update(ok=False, outcome=UNAVAILABLE,
                  reason=f"{reason} (issue {record['issue']}); the probe cursor moves past it")
    return _finish(result, root, root_fd, EXIT_CODES[UNAVAILABLE])


def evaluate(entries, *, archive_root, issue=None, quiet_minutes=DEFAULT_QUIET_MINUTES,
             roots=None, agents=session_retrospective.AGENTS, ops_workspaces=(),
             base=None, bindings=None, skip_recorded=False, facts_only=False,
             max_probes=DEFAULT_MAX_PROBES, checked_at=None):
    """Return `(result, exit_code)` for one run; writes only inside `<archive root>`."""
    root = root_directory(archive_root)
    root_fd = _open_dir(root)
    try:
        return _run(entries, root=root, root_fd=root_fd, issue=issue,
                    quiet_minutes=quiet_minutes, roots=roots, agents=agents,
                    ops_workspaces=ops_workspaces, base=base, bindings=bindings,
                    skip_recorded=skip_recorded, facts_only=facts_only,
                    max_probes=max_probes, checked_at=checked_at)
    finally:
        os.close(root_fd)


def _run(entries, *, root, root_fd, issue=None, quiet_minutes=DEFAULT_QUIET_MINUTES,
         roots=None, agents=session_retrospective.AGENTS, ops_workspaces=(), base=None,
         bindings=None, skip_recorded=False, facts_only=False, max_probes=DEFAULT_MAX_PROBES,
         checked_at=None):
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
              "skipped": [], "probed": [], "unprobed": [], "failed": [], "residue": [],
              "probe_cursor": _snapshot_cursor(root)}
    eligible = [record for record in candidates if record["eligible"]]
    result["residue"] = _residue(root, {record["issue"] for record in candidates})
    # Every readable row, whatever issue it claims, names a directory whose evidence is spoken for;
    # and while one line cannot be parsed, "this directory is unregistered" is not provable.
    rows, broken_lines, torn_tail = retrospective_index._read_rows(root)
    recorded_directories = {str(row["path"]) for row in rows if isinstance(row.get("path"), str)}
    if broken_lines or torn_tail:
        # An unparsable line could be this candidate's own registration, so "not registered yet" is
        # not a conclusion this run can reach. Continuing would either re-authorize a registered
        # directory (unbounded analysis of the same facts) or write a fresh attempt every hour
        # against an archive nobody can read; both are worse than refusing and saying why.
        problems = ([f"line {item['line']} ({item['reason']})" for item in broken_lines]
                    + (["the index tail is incomplete"] if torn_tail else []))
        result.update(ok=False, outcome=UNAVAILABLE,
                      reason="retrospective_index_unusable: " + "; ".join(problems)
                             + "; the index cannot prove which candidates are already registered")
        return _finish(result, root, root_fd, EXIT_CODES[UNAVAILABLE])
    if not eligible:
        result["reason"] = ("no candidate in the list" if not candidates
                            else "no candidate passed the gate")
        return _finish(result, root, root_fd, EXIT_CODES[NO_CANDIDATE])

    # Probe forward from where the last run stopped instead of always re-testing eligible[0]: a
    # fixed list plus an archived prefix would otherwise answer `skipped-recorded` forever and never
    # reach the fresh candidates behind it.
    order = _rotated(eligible, result["probe_cursor"])
    chosen = None
    for record in order[:max_probes]:
        result["probed"].append(record["issue"])
        try:
            facts = _facts(record, roots=roots, agents=agents, bindings=bindings,
                           pinned=record["inputs"]["pinned_sha"])
        except (OSError, ValueError) as error:
            return _failed(result, root, root_fd, record,
                           f"facts_unavailable: {error}", order)
        contamination = _contamination(ops, facts)
        result["self_contamination"] = contamination
        if contamination["verified_absent"] is False:
            # Nothing is written: a facts file that includes the review's own session would be
            # laundered into every report that reads it.
            return _failed(result, root, root_fd, record,
                           "ops_workspace_session_present: the facts would include the review "
                           "itself; run the automation in a worktree that is not being reviewed",
                           order)
        raw = _facts_bytes(facts)
        facts_sha = digest(raw)
        registered = retrospective_index.reports(str(root), issue=record["issue"])
        matching = [row for row in registered["reports"]
                    if (row.get("facts") or {}).get("sha256") == facts_sha]
        entry = {"issue": record["issue"], "state": registered["state"],
                 "matching": len(matching), "answer": registered["answer"],
                 "facts_verdict": (facts.get("completeness") or {}).get("verdict")}
        if skip_recorded and registered["state"] == retrospective_index.ARCHIVED and matching:
            result["skipped"].append(entry)
            continue
        if skip_recorded and matching:
            # A row that still reads back at these digests is not enough on its own: while any
            # index line is unusable the answer is `unverified`, and an unparsable line cannot be
            # attributed, so it cannot prove the report is archived.
            entry["note"] = ("a matching row exists, but the index does not read back as archived, "
                             "so it cannot prove the report was done")
        chosen = (record, facts, raw, facts_sha, registered, entry)
        break

    if result["probed"]:
        result["probe_cursor"] = result["probed"][-1]
    result["unprobed"] = [record["issue"] for record in order[len(result["probed"]):]]
    if chosen is None:
        result.update(outcome=SKIPPED_RECORDED,
                      reason=(f"{len(result['skipped'])} probed candidate(s) already carry these "
                              "exact facts"
                              + (f"; {len(result['unprobed'])} eligible candidate(s) not probed "
                                 f"(--max-probes {max_probes})" if result["unprobed"] else "")))
        return _finish(result, root, root_fd, EXIT_CODES[SKIPPED_RECORDED])

    record, facts, raw, facts_sha, registered, recorded = chosen
    rank = order.index(record)
    result["deferred"] = [item["issue"] for item in order[rank + 1:]]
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

    existing, sizes = _pending_attempt(root, record["issue"], facts_sha, recorded_directories)
    if existing is not None:
        # These exact bytes are already on disk and no report claims them, so nothing is written.
        result.update(ok=outcome != UNAVAILABLE, outcome=outcome, reused=True,
                      reason=f"these facts are already written in {existing.name}; {reason}",
                      attempt={"directory": str(existing),
                               "label": str(existing.relative_to(root)),
                               "facts": {"name": FACTS, "sha256": facts_sha,
                                         "bytes": sizes["facts"], "intended_bytes": len(raw)},
                               "record": str(existing / ATTEMPT_RECORD),
                               "record_bytes": sizes["record"], "partial": False, "reused": True})
        return _finish(result, root, root_fd, EXIT_CODES[outcome])

    try:
        name, durability = _attempt_directory(root_fd, record["issue"], checked)
    except (OSError, ValueError) as error:
        result.update(ok=False, outcome=UNAVAILABLE, partial=True,
                      reason=f"attempt_directory_failed: {error}")
        return _finish(result, root, root_fd, EXIT_CODES[UNAVAILABLE])
    directory = root / name
    result["attempt"] = {"directory": str(directory), "label": name,
                         "facts": {"name": FACTS, "sha256": facts_sha,
                                   "intended_bytes": len(raw), "bytes": None},
                         "record": None, "record_bytes": None, "partial": True, "reused": False,
                         "directory_durable": durability is None}
    receipt = {"schema_version": SCHEMA_VERSION, "kind": "retrospective-automation-attempt",
               "issue": record["issue"], "outcome": outcome, "reason": reason,
               "checked_at": result["checked_at"], "archive_root": str(root), "attempt": name,
               "inputs": record["inputs"], "thresholds": result["thresholds"],
               "self_contamination": result["self_contamination"],
               "facts": {"name": FACTS, "sha256": facts_sha, "bytes": len(raw), "verdict": verdict},
               "recorded": recorded}
    try:
        # Every write goes through the pinned attempt handle, so a swapped path cannot redirect it.
        attempt_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
    except OSError as error:
        result.update(ok=False, outcome=UNAVAILABLE, partial=True,
                      reason=f"attempt_unusable: {error}: the new directory cannot be opened "
                             "without following a link")
        return _finish(result, root, root_fd, EXIT_CODES[UNAVAILABLE])
    try:
        try:
            result["attempt"]["facts"]["bytes"] = _write_at(attempt_fd, FACTS, raw)
        except (OSError, ValueError) as error:
            # The directory is evidence; a usage error would print nothing and hide both it and the
            # fact that this run was not clean.
            result.update(ok=False, outcome=UNAVAILABLE, partial=True,
                          reason=f"attempt_partial: {error}: the attempt directory is incomplete")
            return _finish(result, root, root_fd, EXIT_CODES[UNAVAILABLE])
        try:
            result["attempt"]["record"] = str(directory / ATTEMPT_RECORD)
            result["attempt"]["record_bytes"] = _write_at(attempt_fd, ATTEMPT_RECORD,
                                                         canonical(receipt) + b"\n")
            os.fsync(attempt_fd)
        except (OSError, ValueError) as error:
            # The receipt name is known and its size is not, so `record_bytes` stays null instead of
            # implying no receipt file exists.
            result.update(ok=False, outcome=UNAVAILABLE, partial=True,
                          reason=f"attempt_partial: {error}: the attempt receipt may be incomplete")
            return _finish(result, root, root_fd, EXIT_CODES[UNAVAILABLE])
    finally:
        os.close(attempt_fd)
    result["attempt"]["partial"] = False
    if durability is not None:
        result["attempt"]["durability_error"] = durability
    result.update(ok=result["ok"] and durability is None and outcome != UNAVAILABLE,
                  outcome=outcome,
                  reason=(reason if durability is None else
                          f"{reason}; the attempt directory's parent could not be fsynced "
                          f"({durability})"))
    return _finish(result, root, root_fd, EXIT_CODES[outcome])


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
                                max_probes=args.max_probes)
    except (ValueError, OSError) as error:
        print(canonical({"ok": False, "error": str(error)}).decode("utf-8"), file=sys.stderr)
        return 2
    print(canonical(result).decode("utf-8"))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
