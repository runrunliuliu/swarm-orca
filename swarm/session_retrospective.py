"""Turn finished agent sessions into deterministic facts, not opinions.

What it does NOT do: judge. No finding, no root cause, no proposal - those belong to the review
Skill (`skills/issue-retrospective/`), which reads this module's output plus the pointers it emits.

Three rules that decide most of the code below:

* **Unknown is never zero.** A missing store, an absent field, an unverified counter is reported as
  ``null`` / ``partial`` / ``unverifiable`` - never as ``0``.
* **Tokens are cumulative or incremental depending on the field**, so every adapter names its counter
  semantics explicitly instead of summing whatever looks like a number.
* **A working directory is a candidate, not a match.** One worktree hosts several sessions, and a
  subagent's ``cwd`` may be a subdirectory, so membership uses stored roots plus an issue reference.

Layout: this module owns discovery, intent, pointers, assembly and the CLI. Parsers live in
`session_adapters`, shared primitives in `session_records`, tool classification in `session_taxonomy`.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import stat
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

# Re-exported so callers (tests, docs, `python3 session_retrospective.py`) have one entry point.
from session_adapters import (AGENTS, CONTRACTS, TURN_SEMANTICS, parse_agy, parse_codebuddy,
                              parse_codex_rollout, parse_pi)
from session_records import (_as_dict, _bytes, _exit_code, _iso, _read_lines, _seconds,
                             _sorted_counts, OUTPUT_MARKERS, file_sha256, prefix_sha256)
from session_taxonomy import FULL_SCOPE, TARGETED_SCOPE, classify_tool

# Kept importable from this module: older callers and the tests reach for these names here.
__all__ = ["AGENTS", "CONTRACTS", "anomaly_pointers", "build_facts", "classify_tool", "discover",
           "dispatch_identity", "file_sha256", "final_diff_names", "git_coverage",
           "intent_matches", "issue_refs", "main", "orientation_index", "parse_codebuddy",
           "parse_codex_rollout", "parse_pi", "pi_slug", "prefix_sha256", "resolve_intent",
           "session_windows"]


SCHEMA_VERSION = 1

#: Rules fed by a diagnostic a tool printed; the marker registry lives in `session_records` because
#: the output text is only available while parsing. Derived from the registry so a new marker cannot
#: exist without its rule being listed here.
MARKER_RULES = tuple(sorted({rule for rule, _marker in OUTPUT_MARKERS}))
#: Reads of the same path whose ranges overlap this many times, with no edit in between, are the
#: design's trigger (`method.md` §2.3 calls two re-reads of an unchanged range waste; the slicer's
#: threshold is the design's three, and the analyst settles severity).
REDUNDANT_READ_THRESHOLD = 3

#: Slice rules whose evidence shape does not exist in any transcript this module reads, so they
#: can never fire. Declared in `completeness` rather than left as a silently empty section: an
#: empty pointer list must not read as "no stall" when the rule cannot see anything at all.
UNIDENTIFIABLE_RULES = (
    {"rule": "workspace_trust_stall",
     "reason": ("the directory-trust prompt is a pre-session TUI/startup gate answered before a "
                "session record exists, and no transcript field was found that carries it: the "
                "session stores inspected for this change hold no record of the prompt, so there "
                "is no verified shape to detect. Until a finished-task sample names the field, "
                "this rule is unidentifiable, not clean.")},
)

#: Where the generated index lives inside a worktree, and the row shape that maps a symbol to a
#: file and a line range. The rule that reads it asks one question - was this name already mapped? -
#: so a row whose second cell is not a bare `path:lines` span (the layout table) is not an entry.
ORIENTATION_RELATIVE = os.path.join("swarm", "ORIENTATION.md")
INDEX_ROW = re.compile(r"^\|\s*`(?P<symbol>[A-Za-z_][A-Za-z0-9_]*)`\s*\|\s*`(?P<where>[^`]+)`\s*\|")
IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
#: How many indexed symbols one pointer lists. A session can search for dozens; the pointer
#: names the most-searched ones and states the total, because the analyst opens slices, not
#: symbol lists.
SEARCH_POINTER_SYMBOLS = 12


def orientation_index(worktree):
    """The symbols the generated index already maps to a file and line range.

    Read-only, and "not there" is `missing`, not an empty index: an empty index would make
    `blind_symbol_search` silently unable to fire while looking like a verified "nothing found".
    `status` is `ok`, `empty` (file present, no index rows) or `missing`.
    """
    path = os.path.join(os.path.abspath(worktree), ORIENTATION_RELATIVE)
    try:
        lines = _read_lines(path)
    except OSError:
        return {"status": "missing", "path": ORIENTATION_RELATIVE, "symbols": {}}
    symbols = {}
    for number, line in enumerate(lines, 1):
        text = line.decode("utf-8", "replace") if isinstance(line, bytes) else str(line)
        match = INDEX_ROW.match(text)
        if match and match.group("symbol") not in symbols:
            symbols[match.group("symbol")] = {"line": number, "where": match.group("where")}
    return {"status": "ok" if symbols else "empty", "path": ORIENTATION_RELATIVE,
            "symbols": symbols}


def _indexed_names_in(term, symbols):
    """Indexed names a search pattern names exactly.

    Token comparison, not substring: `file_sha256sum` does not name the indexed `file_sha256`, and a
    rule that fired on it would report a search the index could never have answered.
    """
    text = term if isinstance(term, str) else ""
    found = []
    for token in IDENTIFIER.findall(text):
        if token in symbols and token not in found:
            found.append(token)
    return found


def _call_seconds(call):
    """A call's own wall time, when both ends were recorded and the clock did not run backwards."""
    duration = _seconds(call.get("result_at"), call.get("timestamp"))
    return duration if duration is not None and duration >= 0 else None


def _call_span(call):
    """The last line a call's evidence reaches: its paired result record when that was found."""
    return call.get("result_line") or call.get("line") or 1


def default_roots():
    home = os.path.expanduser("~")
    return {
        "pi": os.environ.get("PI_CODING_AGENT_DIR", "").strip() or os.path.join(home, ".pi", "agent", "sessions"),
        "codex": os.path.join(os.environ.get("CODEX_HOME", "").strip()
                              or os.path.join(home, ".codex"), "sessions"),
        "codex-ark": os.path.join(os.environ.get("CODEX_ARK_HOME", "").strip() or os.path.join(home, ".codex-ark"), "sessions"),
        "trae": os.path.join(home, ".trae", "cli", "sessions"),
        # Antigravity's root is the CLI home, not a sessions directory: brain/<conv>/ holds the rest.
        "agy": os.path.join(home, ".gemini", "antigravity-cli"),
        "codebuddy": (_codebuddy_projects_root(home)),
    }


def _codebuddy_projects_root(home):
    override = os.environ.get("CODEBUDDY_PROJECTS_DIR", "").strip()
    if override:
        return override
    home_override = os.environ.get("CODEBUDDY_HOME", "").strip()
    if home_override:
        return os.path.join(home_override, "projects")
    return os.path.join(home, ".codebuddy", "projects")


def pi_slug(worktree):
    return "--" + str(worktree).strip("/").replace(os.sep, "-").replace("/", "-") + "--"


def discover(roots, worktree, agents=AGENTS):
    """Return candidate transcripts whose stored workspace contains `worktree`.

    Membership is: the session's own `cwd`/`runtime_workspace_roots` equals the worktree or lies
    inside it. A subagent working in `<worktree>/swarm` therefore matches; a session in a sibling
    worktree does not.
    """
    worktree = os.path.abspath(worktree)
    found = []
    discovered = []
    for agent in agents:
        root = roots.get(agent)
        if not root:
            discovered.append({"agent": agent, "root": root, "status": "root_missing", "files": 0})
            continue
        try:
            # One stat decides, and its result is reused: a second `os.path.isdir` is a second
            # syscall whose EIO would be folded into False and read as "this host has no such store".
            info = os.stat(root)
        except (FileNotFoundError, NotADirectoryError):
            discovered.append({"agent": agent, "root": root, "status": "root_missing", "files": 0})
            continue
        except OSError as error:
            discovered.append({"agent": agent, "root": root, "status": "unreadable", "files": 0,
                               "error": _problem(root, error)})
            continue
        if not stat.S_ISDIR(info.st_mode):
            discovered.append({"agent": agent, "root": root, "status": "root_missing", "files": 0})
            continue
        if agent == "agy":
            entries, unbound, problem = _agy_candidates(root, worktree)
            paths = [path for path, _workspace in entries]
        elif agent == "pi":
            paths, problem = _pi_candidates(root, worktree)
            entries = None
        elif agent == "codebuddy":
            paths, problem = _codebuddy_candidates(root, worktree)
            entries = None
        else:
            paths, problem = _rollout_candidates(root, worktree)
            entries = None
        entry = {"agent": agent, "root": root, "status": "ok", "files": len(paths)}
        if problem:
            # A directory that could not be listed is not "no sessions": the unread part could hold
            # the newest activity. The status keeps that difference visible to every consumer.
            entry.update(status="unreadable", error=problem)
        if agent == "agy" and unbound:
            # A conversation with no workspace binding is skipped, which must not read as "no such
            # session": say how many were skipped and why.
            entry["unbound"] = unbound
        discovered.append(entry)
        if entries is None:
            found.extend((agent, path, {}) for path in paths)
        else:
            found.extend((agent, path, {"workspace": workspace})
                         for path, workspace in entries)
    return found, discovered


def _agy_candidates(root, worktree):
    """`brain/<conv-id>/.system_generated/logs/transcript.jsonl`, bound to a worktree through
    `history.jsonl` (newer records carry `conversationId`; older ones only `workspace`).

    No binding means the session cannot be attributed, so it is skipped rather than guessed - the
    caller reports the store as present and the sessions as unbound.
    """
    workspaces = _agy_workspaces(os.path.join(root, "history.jsonl"))
    brain = os.path.join(root, "brain")
    found = []
    unbound = 0
    try:
        conversations = sorted(os.scandir(brain), key=lambda entry: entry.name)
    except OSError as error:
        return found, unbound, _problem(brain, error)
    for conversation in conversations:
        if not conversation.is_dir(follow_symlinks=False):
            continue
        transcript = os.path.join(conversation.path, ".system_generated", "logs", "transcript.jsonl")
        if not os.path.isfile(transcript):
            continue
        workspace = workspaces.get(conversation.name)
        if not workspace:
            unbound += 1
        elif _inside(workspace, worktree):
            found.append((transcript, workspace))
    return found, unbound, None


def _agy_workspaces(history):
    mapping = {}
    try:
        lines = _read_lines(history)
    except OSError:
        return mapping
    for line in lines:
        try:
            record = _as_dict(json.loads(line))
        except ValueError:
            continue
        conversation, workspace = record.get("conversationId"), record.get("workspace")
        if conversation and workspace and conversation not in mapping:
            mapping[conversation] = workspace
    return mapping


def _inside(candidate, worktree):
    resolved = os.path.abspath(candidate)
    return resolved == worktree or resolved.startswith(worktree + os.sep)


def _pi_header_cwd(path):
    """The `cwd` of a pi session's header record, or None when it cannot be read."""
    try:
        with open(path, "rb") as source:
            record = _as_dict(json.loads(source.readline()))
    except (OSError, ValueError):
        return None
    return record.get("cwd")


def _codebuddy_header_cwd(path):
    """The first `cwd` recorded in a CodeBuddy transcript, or None when it cannot be read."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        with os.fdopen(fd, "rb") as source:
            if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                return None
            for line in source:
                try:
                    record = _as_dict(json.loads(line))
                except ValueError:
                    continue
                cwd = record.get("cwd")
                if isinstance(cwd, str) and cwd.strip():
                    return cwd
    except OSError:
        return None
    return None


def _codebuddy_candidates(root, worktree):
    """`<root>/<bucket>/<session-id>.jsonl` whose own record `cwd` lies in `worktree`.

    The bucket name encodes a cwd, but attribution reads each transcript's recorded `cwd` instead
    of decoding it. Symlinks (bucket or file) and nested subagent directories are skipped, and
    each candidate's real path must stay inside the root.
    """
    root_real = os.path.realpath(root)
    paths = []
    problems = []
    try:
        buckets = sorted(os.scandir(root), key=lambda entry: entry.name)
    except OSError as error:
        return [], _problem(root, error)
    for bucket in buckets:
        try:
            if not bucket.is_dir(follow_symlinks=False):
                continue
        except OSError as error:
            problems.append(_problem(bucket.path, error))
            continue
        try:
            entries = sorted(os.scandir(bucket.path), key=lambda entry: entry.name)
        except OSError as error:
            problems.append(_problem(bucket.path, error))
            continue
        for entry in entries:
            try:
                if not entry.is_file(follow_symlinks=False) or not entry.name.endswith(".jsonl"):
                    continue
            except OSError as error:
                problems.append(_problem(entry.path, error))
                continue
            path = entry.path
            if not _inside(os.path.realpath(path), root_real):
                continue
            cwd = _codebuddy_header_cwd(path)
            if isinstance(cwd, str) and _inside(cwd, worktree):
                paths.append(path)
    return paths, (problems[0] if problems else None)


def _problem(path, error):
    """One store path that could not be listed, named the same way in every adapter."""
    return f"{path}: {getattr(error, 'strerror', None) or error}"


def _pi_candidates(root, worktree):
    wanted = {pi_slug(worktree)}
    inside_prefix = pi_slug(worktree)[:-2]  # sessions started in a subdirectory of the worktree
    paths = []
    try:
        entries = sorted(os.scandir(root), key=lambda entry: entry.name)
    except OSError as error:
        return [], _problem(root, error)
    problem = None
    for entry in entries:
        if not entry.is_dir(follow_symlinks=False):
            continue
        if entry.name not in wanted and not entry.name.startswith(inside_prefix + "-"):
            continue
        try:
            inner = sorted(os.scandir(entry.path), key=lambda item: item.name)
        except OSError as error:
            problem = problem or _problem(entry.path, error)
            continue
        for item in inner:
            if not item.is_file(follow_symlinks=False) or not item.name.endswith(".jsonl"):
                continue
            # The directory name is a slug of the starting directory, and a sibling worktree whose
            # name extends this one ("issue-89-other") shares the prefix. The header records the
            # actual cwd, so a prefix-only match must be confirmed there; an exact slug needs no
            # confirmation because it can only name this worktree.
            if entry.name != pi_slug(worktree):
                cwd = _pi_header_cwd(item.path)
                if cwd is None or not _inside(cwd, worktree):
                    continue
            paths.append(item.path)
    return paths, problem


def _rollout_candidates(root, worktree):
    paths = []
    problems = []
    for day in _walk_dirs(root, depth=3, problems=problems):
        try:
            entries = sorted(os.scandir(day), key=lambda entry: entry.name)
        except OSError as error:
            problems.append(_problem(day, error))
            continue
        for entry in entries:
            if not entry.is_file(follow_symlinks=False) or not entry.name.endswith(".jsonl"):
                continue
            if not entry.name.startswith("rollout-"):
                continue
            meta = _first_payload(entry.path)
            if _workspace_matches(meta, worktree):
                paths.append(entry.path)
    return paths, (problems[0] if problems else None)


def _walk_dirs(root, depth, problems=None):
    """Yield directories up to `depth` levels below `root` (day partitions, nothing deeper).

    A directory that cannot be listed is appended to `problems` (when the caller passed a list) and
    still yielded: the caller decides whether the unread part matters, this helper does not guess.
    """
    problems = problems if problems is not None else []
    level = [root]
    for _ in range(depth):
        next_level = []
        for base in level:
            try:
                with os.scandir(base) as entries:
                    for entry in entries:
                        if entry.is_dir(follow_symlinks=False):
                            next_level.append(entry.path)
            except OSError as error:
                problems.append(_problem(base, error))
                continue
        yield from sorted(level)
        level = next_level
    yield from sorted(level)


def _first_payload(path):
    try:
        with open(path, "rb") as source:
            return _as_dict(_as_dict(json.loads(source.readline())).get("payload"))
    except (OSError, ValueError):
        return {}


def _workspace_matches(meta, worktree):
    candidates = [meta.get("cwd")] + list(meta.get("runtime_workspace_roots") or [])
    for candidate in candidates:
        if not candidate:
            continue
        resolved = os.path.abspath(candidate)
        if resolved == worktree or resolved.startswith(worktree + os.sep):
            return True
    return False


# --- intent ------------------------------------------------------------------------------
#: A Worker transcript starts either with the launch preamble (its brief stays in the durable
#: Dispatch inbox) or with the pasted dispatch body (the brief is the user text). Both name ids, and
#: only the body carries the brief - which is why "the user text names no issue" is not evidence
#: that a Worker belongs elsewhere.
WORKER_LAUNCH = "You are a newly launched Orca Worker"
WORKER_BODY = "You are a dispatched worker"
EXPECTED_IDS = re.compile(r"Expected Task:\s*(?P<task>\S+?);\s*expected Dispatch:\s*(?P<dispatch>[^\s.]+)")
TASK_ID = re.compile(r"Your task ID is:\s*(?P<task>\S+)")
ISSUE_REF = re.compile(r"(?:#|issues/|issue-|issue )(\d+)(?!\d)")


def issue_refs(text):
    """Every issue number a piece of text names, in order, so two channels can be compared."""
    return sorted({match.group(1) for match in ISSUE_REF.finditer(text or "")}, key=int)


def dispatch_identity(session):
    """The task/dispatch ids a Worker transcript states, or None when it is not a Worker session.

    `statement_at` is where the session's own task statement begins: the injected instructions a
    harness prepends (AGENTS.md, environment context) come first and are not this session's brief.
    """
    text = session.get("user_text") or ""
    markers = [index for index in (text.find(WORKER_LAUNCH), text.find(WORKER_BODY)) if index >= 0]
    if not markers:
        return None
    identity = {"task": None, "dispatch": None, "statement_at": min(markers)}
    match = EXPECTED_IDS.search(text)
    if match:
        identity.update(task=match.group("task"), dispatch=match.group("dispatch"))
    elif match := TASK_ID.search(text):
        identity["task"] = match.group("task")
    return identity


def resolve_intent(session, issue, bindings=None):
    """Who does this session belong to, and what says so.

    ``match`` is three-valued. ``None`` means *no evidence either way* - a dispatched Worker whose
    inbox was never read is unverified, not a mismatch; folding that into ``False`` drops a real
    session from every statistic while looking like a clean exclusion.

    ``source`` names the channel: ``user_text``, ``dispatch`` (an explicit binding or the Dispatch
    inbox text) or ``unknown``.

    Admittance comes from any positive channel; a negative is only taken from a channel that states
    the session's own task, so polling elsewhere in the same session cannot exclude it.
    """
    result = {"match": None, "source": "unknown", "issues": [], "dispatched": False}
    identity = dispatch_identity(session)
    if identity:
        result.update(dispatched=True, task_id=identity["task"], dispatch_id=identity["dispatch"])
    if not issue:
        # No target, no judgement: the same rule the plain path always had.
        return result
    target = str(issue).lstrip("#")
    if not identity:
        text = session.get("user_text") or ""
        if not text:
            return result
        refs = issue_refs(text)
        return {**result, "match": target in refs, "source": "user_text", "issues": refs}
    bound = _bound_issue(identity, bindings)
    if bound is not None:
        refs = _binding_refs(bound)
        return {**result, "match": target in refs, "source": "dispatch", "issues": refs}
    # A pasted dispatch body is this session's own task statement, so it decides before other inbox
    # text does: a Worker whose body names the issue stays admitted even when the same session also
    # polled a different terminal's inbox.
    statement_refs = issue_refs((session.get("user_text") or "")[identity["statement_at"]:])
    if target in statement_refs:
        return {**result, "match": True, "source": "user_text", "issues": statement_refs}
    inbox_refs = sorted({number for entry in session.get("dispatch_text") or []
                         for number in issue_refs(entry.get("text"))}, key=int)
    if target in inbox_refs:
        return {**result, "match": True, "source": "dispatch", "issues": inbox_refs}
    # No positive evidence left: a mismatch needs an authoritative negative, and half a brief is not
    # one - if the text was cut off, the issue may be in the part we could not read.
    if statement_refs:
        return {**result, "match": False, "source": "user_text", "issues": statement_refs}
    if inbox_refs and not session.get("dispatch_text_truncated"):
        return {**result, "match": False, "source": "dispatch", "issues": inbox_refs}
    return {**result, "issues": inbox_refs}


def _bound_issue(identity, bindings):
    """The issue an explicit dispatch/task binding names, or None. Never guessed from paths."""
    for key in (identity.get("dispatch"), identity.get("task")):
        if key and bindings and key in bindings:
            return bindings[key]
    return None


def _binding_refs(bound):
    """Issue numbers a binding names.

    The binding value is an issue by construction, so a bare number counts too: the documented
    ``--dispatch-binding ctx_x=89`` must not fall through to ``issue_refs`` (which only matches
    ``#89`` / ``issues/89``) and silently exclude the Worker it was meant to admit.
    """
    refs = issue_refs(bound)
    if refs:
        return refs
    bare = str(bound).strip().lstrip("#")
    return [bare] if bare.isdigit() else []


def intent_matches(session, issue, bindings=None):
    """Does this session belong to `issue`? True, False, or None when nothing decides it."""
    return resolve_intent(session, issue, bindings)["match"]

def anomaly_pointers(sessions, thresholds=None, orientation=None, worktree=None,
                     abandoned=None):
    """Emit evidence pointers for the slices a reviewer should read, never a conclusion.

    `worktree` + `abandoned` (the `completeness["abandoned_file_edits"]` entry) feed the one
    rule that compares transcript edit targets against the measured `base..HEAD` diff; without
    them - or when the diff is not `measured` - that rule stays silent by design.
    """
    limits = {"turn_seconds": 180, "idle_seconds": 120, "consecutive_errors": 2}
    limits.update(thresholds or {})
    pointers = []

    def pointer(session, rule, summary, line, extra=None):
        entry = {
            "trigger_rule": rule,
            "agent": session["agent"],
            "session_id": session.get("session_id"),
            "path": session["path"],
            "sha256": session.get("sha256"),
            "line_start": line,
            "line_end": line,
            "prefix_sha256": prefix_sha256(session["path"], line),
            "summary": summary,
        }
        if extra:
            entry.update(extra)
        pointers.append(entry)

    for session in sessions:
        for turn in session.get("turns") or []:
            duration = turn.get("duration_s")
            if duration is not None and duration > limits["turn_seconds"]:
                pointer(session, "turn_duration_outlier",
                        f"turn {turn['index']} took {duration}s", turn.get("line") or 1,
                        {"measured_waste": {"turns": 1, "wall_seconds": duration}})
        calls = session.get("tool_calls") or []
        streak = 0
        for call in calls:
            rejection = call.get("zsh_glob_rejection")
            if rejection:
                code = call.get("exit_code")
                extra = {"masked_by_exit_zero": None if code is None else code == 0,
                         "name": call.get("name"), "kind": call.get("kind"),
                         "command": call.get("command")}
                duration = _seconds(rejection.get("next_timestamp"), rejection.get("timestamp"))
                timing = "wall_seconds unknown: missing adjacent record or valid timestamps"
                if duration is not None and duration >= 0:
                    timing = "wall_seconds is a slice estimate, not command execution time"
                    extra["measured_waste"] = {
                        "turns": 1, "wall_seconds": duration, "source": "slice",
                        "basis": (f"Same-session next recorded line {rejection['next_line']} timestamp "
                                  f"minus paired tool result line {rejection['line']} timestamp; "
                                  "turns counts one affected call.")}
                    extra["line_end"] = rejection["next_line"]
                    extra["prefix_sha256"] = prefix_sha256(session["path"], rejection["next_line"])
                elif duration is not None:
                    timing = "wall_seconds unknown: adjacent timestamps run backwards"
                pointer(session, "silent_check_skipped",
                        f"tool call {call.get('index')} output contains zsh glob rejection marker "
                        f"`{rejection['marker']}`; {timing}", rejection["line"], extra)
            if call.get("ok") is False:
                streak += 1
                if streak == limits["consecutive_errors"]:
                    pointer(session, "consecutive_tool_error",
                            f"{streak} consecutive failing tool calls ending {call.get('name')}",
                            call.get("line") or 1)
            else:
                streak = 0
        for index, call in enumerate(calls):
            if call.get("kind") == "edit":
                if _edit_test_edit(calls, index):
                    pointer(session, "edit_thrashing",
                            "edit -> failing test -> edit on the same session", call.get("line") or 1)
                    break
        for repeat in _repeated_commands(calls):
            rule = ("test_repeat_without_edit" if repeat["kind"] == "test"
                    else "duplicate_command_without_edit")
            pointer(session, rule,
                    f"`{repeat['command']}` ran twice with no edit in between "
                    f"(outcome: {repeat['outcome']})", repeat["line"],
                    {"measured_waste": {"turns": 1, "wall_seconds": repeat["wall_seconds"]}})
        test_calls = [call for call in calls if call.get("kind") == "test"]
        for previous, current in zip(test_calls, test_calls[1:]):
            if previous.get("ok") is False and current.get("ok") is False:
                between = [call for call in calls
                           if previous["index"] < call["index"] < current["index"]
                           and call.get("kind") == "edit"]
                if not between:
                    pointer(session, "repeated_failing_test",
                            "same failing test repeated with no edit in between", current.get("line") or 1)
                    break
        if session.get("thread_source") == "subagent" and session.get("parent_thread_id"):
            gap, line = _handoff_gap(session, sessions)
            if gap is not None and gap > limits["idle_seconds"]:
                pointer(session, "idle_gap_gt_120s",
                        f"subagent finished {gap}s before the parent recorded anything", line or 1,
                        {"measured_waste": {"turns": 0, "wall_seconds": gap}})
    _inter_session_gaps(sessions, limits["idle_seconds"], pointer)
    _blind_symbol_search(sessions, pointer, orientation)
    _full_suite_runs(sessions, pointer)
    _redundant_reads(sessions, pointer)
    _output_markers(sessions, pointer)
    _abandoned_file_edits(sessions, pointer, worktree, abandoned)
    return sorted(pointers, key=lambda item: (item["agent"], item["path"], item["line_start"],
                                              item["trigger_rule"]))


def _redundant_reads(sessions, pointer):
    """The same line range of the same file read again, with no edit in between.

    The unit is a cluster of overlapping ranges inside one edit-free stretch: line 10..30, 20..40,
    35..50 are one cluster (three overlapping reads, one slice to open), while a read after an edit
    starts a new one because the file may have changed underneath it.

    Evidence, not a verdict: a read-only review legitimately opens the same range several times with
    no edit, and `method.md` §2.3 is where that is judged.
    """
    for session in sessions:
        calls = session.get("tool_calls") or []
        by_path = {}
        for position, call in enumerate(calls):
            target = call.get("read_target")
            if call.get("kind") == "read" and target:
                by_path.setdefault(target["path"], []).append((position, call, target))
        for path in sorted(by_path):
            for cluster in _read_clusters(by_path[path], calls):
                if len(cluster) < REDUNDANT_READ_THRESHOLD:
                    continue
                first, last = cluster[0][1], cluster[-1][1]
                repeated = [call for _position, call, _target in cluster[1:]]
                durations = [_call_seconds(call) for call in repeated]
                known = [duration for duration in durations if duration is not None]
                extra = {"path": path,
                         "reads": len(cluster),
                         "ranges": [[target["start"], target["end"]]
                                    for _position, _call, target in cluster],
                         "tools": sorted({str(call.get("name")) for _position, call, _t in cluster}),
                         "range_source": cluster[0][2].get("source")}
                measured = _waste(len(repeated), known, len(durations) - len(known))
                if measured:
                    extra["measured_waste"] = measured
                summary = (f"`{path}` read {len(cluster)} times over overlapping ranges with no edit "
                           f"in between" + _waste_note(known, len(durations) - len(known)))
                end = _call_span(last)
                pointer(session, "redundant_read", summary, first.get("line") or 1,
                        {**extra, "line_end": end,
                         "prefix_sha256": prefix_sha256(session["path"], end)})


def _read_clusters(entries, calls):
    """Overlapping read clusters within one edit-free stretch of `entries` (same path, in order)."""
    clusters, current = [], []
    previous_position = None
    for position, call, target in entries:
        if previous_position is not None:
            edited = any(item.get("kind") == "edit"
                         for item in calls[previous_position + 1:position])
            if edited:
                if current:
                    clusters.append(current)
                current = []
        previous_position = position
        if current and not _overlaps(current[-1][2], target):
            clusters.append(current)
            current = []
        current.append((position, call, target))
    if current:
        clusters.append(current)
    return clusters


def _overlaps(left, right):
    """Two ranges overlap, where `end = None` means "to end of file"."""
    left_end = float("inf") if left.get("end") is None else left["end"]
    right_end = float("inf") if right.get("end") is None else right["end"]
    return left["start"] <= right_end and right["start"] <= left_end


def _output_markers(sessions, pointer):
    """Diagnostics a tool printed: a refused search, an observation timeout, a gate bounce.

    One rule per marker family. `retried` separates "the gate spoke and the work tried again" from
    "the gate spoke and the work stopped" - both are facts, and `method.md` §2.6 is where a single
    guard refusal is read as the guard working rather than as waste.
    """
    for session in sessions:
        calls = session.get("tool_calls") or []
        for position, call in enumerate(calls):
            for hit in call.get("output_markers") or []:
                rule = hit.get("rule")
                if rule not in MARKER_RULES:
                    continue
                extra = {"marker": hit.get("marker"), "name": call.get("name"),
                         "kind": call.get("kind"), "command": call.get("command")}
                if position + 1 < len(calls):
                    following = calls[position + 1]
                    extra["next_line"] = following.get("line")
                    extra["next_kind"] = following.get("kind")
                if rule == "protocol_gate_bounce":
                    # The same command run again is a retry; a different command may be the repair,
                    # which the analyst reads from `next_*`. Neither is guessed as "the fix".
                    retry = next((later for later in calls[position + 1:]
                                  if call.get("command") and later.get("command") == call.get("command")),
                                 None)
                    extra["retried"] = retry is not None
                    if retry is not None:
                        extra["retried_at_line"] = retry.get("line")
                duration = _call_seconds(call)
                if duration is not None:
                    extra["measured_waste"] = {"turns": 1, "wall_seconds": duration}
                if rule == "search_guard_refused":
                    summary = ("the search-scope guard refused this call; the refusal wording comes "
                               "from the agent-runtime hook, not from this repository")
                elif rule == "observation_timeout":
                    summary = (f"`{hit.get('marker')}` printed: the observation budget timed out or "
                               "was busy during this call")
                else:
                    summary = (f"control-plane gate `{hit.get('marker')}` printed"
                               + (f"; the same command ran again at line {extra.get('retried_at_line')}"
                                  if extra.get("retried") else "; not retried as-is"))
                pointer(session, rule, summary, call.get("line") or 1, extra)


def _repo_path(raw, session, worktree):
    """A transcript edit target as a worktree-relative path, or None when it cannot be one.

    Relative paths resolve against the session's recorded `cwd` (the directory the agent's
    shell actually ran in), absolute paths against the worktree root; anything landing outside
    - including `~` expansions that leave it - is not repo evidence and is dropped, not guessed.
    """
    text = os.path.expanduser(str(raw).strip().strip("'\""))
    if not text or text in (".", ".."):
        return None
    if not os.path.isabs(text):
        base = session.get("cwd")
        base = base if isinstance(base, str) and base.strip() else worktree
        text = os.path.join(base, text)
    resolved = os.path.realpath(text)
    root = os.path.realpath(worktree)
    if resolved != root and not resolved.startswith(root + os.sep):
        return None
    rel = os.path.relpath(resolved, root)
    return None if rel in (".", "..") or rel.startswith(".." + os.sep) else rel


def _covered_by_diff(path, changed):
    """The edit left a trace in the final diff: the path itself, or something under it.

    An edit target can name a directory (`cp -r a b`, `mv d1 d2`); the diff lists files, so a
    directory operand is covered when any changed path sits beneath it.
    """
    prefix = path.rstrip("/") + "/"
    return any(name == path or name.startswith(prefix) for name in changed)


def _abandoned_file_edits(sessions, pointer, worktree, abandoned):
    """Files the session edited that the measured `base..HEAD` diff does not contain.

    Three honest states, mirroring `git_coverage`: only `measured` can emit - `unverified`
    (no `--base`) and `unavailable` (git would not answer) are completeness facts, and an
    empty pointer list under them means "not checked", never "nothing abandoned". Within a
    measured run, edit calls whose targets did not parse (`edit_paths` None) are counted as
    unresolved rather than silently treated as clean.
    """
    if worktree is None or not abandoned or abandoned.get("status") != "measured":
        return
    changed = set(abandoned.get("diff_paths") or [])
    base = abandoned.get("base")
    head = (abandoned.get("head") or "")[:12]
    for session in sessions:
        touched = {}   # repo path -> the calls that wrote it
        edited_calls = unresolved = 0
        for call in session.get("tool_calls") or []:
            if call.get("kind") != "edit":
                continue
            paths = call.get("edit_paths")
            if paths is None:
                unresolved += 1
                continue
            resolved = [_repo_path(raw, session, worktree) for raw in paths]
            resolved = [path for path in resolved if path]
            if not resolved:
                continue
            edited_calls += 1
            for path in resolved:
                touched.setdefault(path, []).append(call)
        gone = sorted(path for path in touched if not _covered_by_diff(path, changed))
        if not gone:
            continue
        evidence = [call for path in gone for call in touched[path]]
        first = min(call.get("line") or 1 for call in evidence)
        last = max(_call_span(call) for call in evidence)
        names = ", ".join(gone[:8]) + (f" (+{len(gone) - 8} more)" if len(gone) > 8 else "")
        pointer(session, "abandoned_file_edits",
                f"{len(gone)} file(s) edited in this session are absent from the "
                f"{base}..{head} diff: {names}",
                first,
                {"status": "measured", "abandoned_paths": gone,
                 "edited_calls": edited_calls, "unresolved_edit_calls": unresolved,
                 "final_diff_paths": sorted(changed),
                 "line_end": last,
                 "prefix_sha256": prefix_sha256(session["path"], last)})


def _blind_symbol_search(sessions, pointer, orientation):
    """Searches for names the generated index already maps to code, one pointer per session.

    Evidence, not a verdict: the index proves the location was knowable inside the worktree, and
    `method.md` §2.3 decides whether searching was waste (a read-only task that never edits still
    legitimately looks things up). One pointer per session rather than per symbol: the analyst opens
    slices, not symbol lists, and `symbols` names every hit with the index line that already had it.
    """
    symbols = (orientation or {}).get("symbols") or {}
    if not symbols:
        return
    for session in sessions:
        hits = {}
        hit_calls = []
        for call in session.get("tool_calls") or []:
            if call.get("kind") != "search":
                continue
            named = []
            for term in call.get("search_terms") or []:
                for name in _indexed_names_in(term, symbols):
                    if name not in named:
                        named.append(name)
            if not named:
                continue
            # `turns` and the "search call(s)" count are calls, not (call, symbol) pairs: one call
            # that names two indexed symbols is still one search. `symbols[]` keeps the per-symbol
            # hit count for the analyst.
            hit_calls.append(call)
            for name in named:
                hit = hits.setdefault(name, {"searches": 0, "first": call.get("line") or 1,
                                             "last": None})
                hit["searches"] += 1
                hit["last"] = max(hit["last"] or 0, _call_span(call))
        if not hit_calls:
            continue
        ordered = sorted(hits.items(), key=lambda item: (-item[1]["searches"], item[0]))
        start = min((call.get("line") or 1) for call in hit_calls)
        end = max(_call_span(call) for call in hit_calls)
        durations = [_call_seconds(call) for call in hit_calls]
        known = [duration for duration in durations if duration is not None]
        unknown = len(durations) - len(known)
        searches = len(hit_calls)
        listed = ordered[:SEARCH_POINTER_SYMBOLS]
        extra = {"symbols": [{"symbol": name, "index_line": symbols[name]["line"],
                             "index_where": symbols[name]["where"],
                             "searches": hit["searches"]} for name, hit in listed],
                 "symbols_total": len(ordered), "searches": searches}
        measured = _waste(searches, known, unknown)
        if measured:
            extra["measured_waste"] = measured
        names = ", ".join(f"`{name}`" for name, _hit in listed)
        more = f" and {len(ordered) - len(listed)} more" if len(ordered) > len(listed) else ""
        summary = (f"{searches} search call(s) for indexed name(s): {names}{more} - each already "
                   f"mapped in {ORIENTATION_RELATIVE} by file and line range"
                   + _waste_note(known, unknown))
        pointer(session, "blind_symbol_search", summary, start,
                {**extra, "line_end": end,
                 "prefix_sha256": prefix_sha256(session["path"], end)})


def _full_suite_runs(sessions, pointer):
    """Repeated whole-suite runs while a narrower entry was demonstrably available.

    "Available" is evidence, not a guess: some session for this issue ran a targeted runner
    (`run_blast.sh`, `--modules`, one module), so the mapping existed in the repository the agent was
    working in. Where that evidence is absent the pointer is not emitted - an unknown narrower path
    is not a waste claim, and `summary_metrics.test_scope` still counts the runs.

    Every hit is still one step from a finding: a brief can require a full run before archiving, and
    `method.md` §4 step 4 strips those.
    """
    targeted = sum(1 for session in sessions for call in session.get("tool_calls") or []
                   if call.get("test_scope") == TARGETED_SCOPE)
    if not targeted:
        return
    for session in sessions:
        calls = [call for call in session.get("tool_calls") or []
                 if call.get("test_scope") == FULL_SCOPE]
        if len(calls) < 2:
            continue
        durations = [_call_seconds(call) for call in calls]
        known = [duration for duration in durations if duration is not None]
        extra = {"full_suite_calls": len(calls),
                 "targeted_calls_in_session": sum(
                     1 for call in session.get("tool_calls") or []
                     if call.get("test_scope") == TARGETED_SCOPE),
                 "targeted_calls_in_issue": targeted,
                 "first_command": str(calls[0].get("command") or "")[:160]}
        measured = _waste(len(calls), known, len(durations) - len(known))
        if measured:
            extra["measured_waste"] = measured
        summary = (f"{len(calls)} whole-suite runs in one session while {targeted} targeted run(s) "
                   f"exist for this issue"
                   + _waste_note(known, len(durations) - len(known)))
        end = max(_call_span(call) for call in calls)
        pointer(session, "unnecessary_full_suite", summary, calls[0].get("line") or 1,
                {**extra, "line_end": end,
                 "prefix_sha256": prefix_sha256(session["path"], end)})


def _waste(turns, durations, unknown):
    """`measured_waste` only when every call in the slice stated its own duration.

    A partial sum would read as the slice's total, so a slice with one unmeasured call carries no
    `measured_waste` at all and says so in its summary; the analyst then times it, which the report
    validator requires to be marked `source: "slice"`.
    """
    if not durations or unknown:
        return None
    return {"turns": turns, "wall_seconds": round(sum(durations), 3)}


def _waste_note(durations, unknown):
    if durations and not unknown:
        return ""
    if not durations:
        return f"; wall_seconds unknown: none of {unknown} call(s) recorded a paired result"
    return f"; wall_seconds unknown: {unknown} call(s) recorded no paired result"


def _inter_session_gaps(sessions, threshold, pointer):
    """The wait between two sessions in the same worktree. It is a fact, not a verdict: a brief can
    require a human to hand off, and no transcript records who started the next session - which is
    exactly why the gap needs a pointer instead of being inferred."""
    ordered = sorted((session for session in sessions if session.get("first_at")),
                     key=lambda session: session["first_at"])
    for previous, current in zip(ordered, ordered[1:]):
        ends = [turn.get("ended_at") for turn in previous.get("turns") or [] if turn.get("ended_at")]
        end = ends[-1] if ends else previous.get("last_at")
        gap = _seconds(current.get("first_at"), end)
        if gap is not None and gap > threshold:
            before, after = previous.get("session_id"), current.get("session_id")
            pointer(current, "inter_session_gap_gt_60s",
                    f"{gap}s between {before} ending and {after} starting; the transcript does not "
                    f"record who or what started the second session", 1,
                    {"measured_waste": {"turns": 0, "wall_seconds": gap}})


def _repeated_commands(calls):
    """The second run of an identical command with no edit in between.

    Not every hit is waste - a brief can require a re-run to capture archive evidence - so this emits
    a pointer and the analyst strips the mandated ones (method.md step 4). A failing test is left to
    `repeated_failing_test`, which says something different: the failure was not understood.
    """
    seen = {}
    repeats = []
    for call in calls:
        if call.get("kind") == "edit" and call.get("ok") is not False:
            seen.clear()
            continue
        key = call.get("command")
        if not key:
            continue
        first = seen.get(key)
        seen[key] = call
        # A known failure is `ok is False`; `ok` is None when the transcript states no exit code, and
        # that is left to repeated_failing_test rather than read as a success here.
        if first is None or first.get("ok") is False or call.get("ok") is False:
            continue
        if call.get("kind") == "test" and first.get("kind") != "test":
            continue
        wall = _seconds(call.get("timestamp"), first.get("timestamp"))
        outcome = "ok" if first.get("ok") is True and call.get("ok") is True else "unknown"
        repeats.append({"kind": call.get("kind"), "line": call.get("line") or 1,
                        "command": key[:120], "wall_seconds": wall, "outcome": outcome})
    return repeats


def _edit_test_edit(calls, start):
    seen_test = False
    seen_second_edit = False
    for call in calls[start + 1:]:
        if call.get("kind") == "edit":
            if seen_test:
                seen_second_edit = True
                break
        elif call.get("kind") == "test":
            if call.get("ok") is False:
                seen_test = True
            else:
                seen_test = False
    return seen_test and seen_second_edit


def _handoff_gap(child, sessions):
    parent = next((item for item in sessions
                   if item.get("session_id") == child.get("parent_thread_id")), None)
    if parent is None:
        return None, None
    # The child's own reported turn end is the moment the parent could have consumed a result;
    # its last file record may be a later bookkeeping line.
    ends = [turn.get("ended_at") for turn in child.get("turns") or [] if turn.get("ended_at")]
    end = ends[-1] if ends else child.get("last_at")
    if not end:
        return None, None
    after = _first_line_after(parent["path"], end)
    if after is None:
        return None, None
    gap = _seconds(after[1], end)
    return gap, after[0]


def _first_line_after(path, moment):
    for index, line in enumerate(_read_lines(path), 1):
        try:
            record = json.loads(line)
        except ValueError:
            continue
        stamp = _iso(record.get("timestamp"))
        if stamp and _seconds(stamp, moment) is not None and _seconds(stamp, moment) >= 0:
            return index, stamp
    return None


# --- commit coverage ----------------------------------------------------------------------
# A session window is where the facts can see work happening. A commit inside one is covered; a
# commit outside every one of them is work the transcripts never recorded, which the totals must not
# present as the whole task (issue #110: 3 commits and a next-day close landed after the last
# recorded turn and nothing in the facts said so).

def _moment(value):
    """An aware datetime for an already-normalised timestamp, or None."""
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


def session_windows(sessions):
    """Merged [start, end] spans of the sessions that both recorded a turn and were admitted.

    The window is first turn start to last stored line, not each turn's `ended_at`: in `pi` a turn
    ends at the last assistant message, while the tool result that message produced - possibly the
    commit itself - is a later record. Comparing a commit with `ended_at` would report work the
    session did as work no session covered.
    """
    spans = []
    for session in sessions:
        if not session.get("turns"):
            continue
        starts = [moment for moment in (_moment(turn.get("started_at"))
                                        for turn in session["turns"]) if moment]
        start = min(starts) if starts else _moment(session.get("first_at"))
        ends = [moment for moment in (_moment(turn.get("ended_at")) for turn in session["turns"])
                if moment]
        end = _moment(session.get("last_at")) or (max(ends) if ends else None)
        if start and end and end >= start:
            spans.append((start, end))
    spans.sort()
    merged = []
    for start, end in spans:
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return merged


GIT_TIMEOUT = 30


def _git(worktree, args):
    """One read-only git command, or None when git is missing, slow, or the directory is no repo."""
    env = dict(os.environ, GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0", LC_ALL="C")
    try:
        return subprocess.run(["git", "--no-optional-locks", "-C", str(worktree), *args],
                              capture_output=True, text=True, timeout=GIT_TIMEOUT, env=env,
                              check=False)
    except (OSError, subprocess.SubprocessError):
        return None


def _commit_iso(epoch):
    try:
        return datetime.fromtimestamp(int(epoch), tz=timezone.utc).isoformat().replace("+00:00", "Z")
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def git_coverage(worktree, base, windows, issue_closed_at=None):
    """Compare commit committer times with `windows`, using read-only git metadata only.

    Only `rev-parse`, `merge-base` and `git log --no-patch` (commit headers): no diff, no commit
    body, no network. A failed read is `unavailable` and a missing `--base` is `unverified`; neither
    is recorded as zero commits, and neither invents a gap the bytes do not support.
    """
    unknown = {"status": "unverified", "base": base, "issue_closed_at": issue_closed_at,
               "reason": "no --base given, so commit times were not compared with session windows"}
    if not base:
        return unknown
    if str(base).startswith("-"):
        return {**unknown, "status": "unavailable",
                "reason": f"base {base!r} is an option, not a revision"}
    head = _git(worktree, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
    if head is None or head.returncode != 0:
        return {**unknown, "status": "unavailable",
                "reason": f"HEAD does not resolve to a commit in {worktree}"}
    base_rev = _git(worktree, ["rev-parse", "--verify", "--quiet", f"{base}^{{commit}}"])
    if base_rev is None or base_rev.returncode != 0:
        return {**unknown, "status": "unavailable",
                "reason": f"base {base!r} does not resolve to a commit in {worktree}"}
    head_sha, base_sha = head.stdout.strip(), base_rev.stdout.strip()
    merge_base = _git(worktree, ["merge-base", base_sha, head_sha])
    if merge_base is None or merge_base.returncode != 0 or not merge_base.stdout.strip():
        # Two commits with no common ancestor: the range is not comparable, which is unknown, not 0.
        return {**unknown, "status": "unavailable",
                "reason": f"{base!r} and HEAD have no merge-base"}
    merge_sha = merge_base.stdout.strip()
    log = _git(worktree, ["log", "--no-patch", "--no-notes", "--no-decorate",
                          "--format=%H%x09%ct", f"{merge_sha}..{head_sha}"])
    if log is None or log.returncode != 0:
        return {**unknown, "status": "unavailable", "reason": "git log failed for the commit range"}
    moments = []
    for line in log.stdout.splitlines():
        _, _, epoch = line.partition("\t")
        stamp = _commit_iso(epoch.strip())
        if stamp is None:
            return {**unknown, "status": "unavailable",
                    "reason": "a commit in the range states no readable committer timestamp"}
        moments.append(stamp)
    outside = sum(1 for stamp in moments
                  if not any(start <= _moment(stamp) <= end for start, end in windows))
    return {"status": "measured", "base": base, "merge_base": merge_sha, "head": head_sha,
            "commits": len(moments), "commits_inside_session_windows": len(moments) - outside,
            "commits_outside_session_windows": outside,
            "first_git_activity_at": min(moments) if moments else None,
            "last_git_activity_at": max(moments) if moments else None,
            "issue_closed_at": issue_closed_at}


def _coverage_gap(coverage, issue_closed_at):
    """The gap a measured, uncovered commit makes; None when there is nothing to report."""
    outside = coverage.get("commits_outside_session_windows") or 0
    if coverage.get("status") != "measured" or outside <= 0:
        return None
    gap = {"kind": "git_activity_outside_sessions", "count": outside,
           "commits_outside_session_windows": outside,
           "last_git_activity_at": coverage.get("last_git_activity_at"),
           "detail": (f"{outside} of {coverage['commits']} commit(s) in "
                      f"{coverage['merge_base'][:12]}..{coverage['head'][:12]} fall outside every "
                      "admitted session window; summary_metrics are a lower bound for this task")}
    if issue_closed_at:
        gap["issue_closed_at"] = issue_closed_at
    return gap


def _coverage_text(coverage):
    """One human-readable line for `--explain`; never reads as a count when the check did not run."""
    if coverage.get("status") == "measured":
        return (f"{coverage['commits']} commit(s), "
                f"{coverage['commits_outside_session_windows']} outside session windows, "
                f"last at {coverage.get('last_git_activity_at')}")
    return f"{coverage.get('status')} ({coverage.get('reason')})"

INPUT_KEYS = ("worktree", "pinned_sha", "closed_at", "dispatch_bindings", "session_roots")
INPUT_STATUSES = ("resolved", "missing", "unavailable")


def _argument_inputs(worktree, dispatch_bindings, base, issue_closed_at, roots, roots_given):
    """Provenance for inputs handed in as arguments: nothing was fetched, so `at` stays null."""
    return {
        "worktree": {"value": os.path.realpath(worktree), "status": "resolved",
                     "source": "argument:worktree", "at": None},
        "pinned_sha": ({"value": base, "status": "resolved", "source": "argument:base", "at": None}
                       if base else {"value": None, "status": "missing",
                                     "source": "argument:base", "at": None,
                                     "detail": "no baseline given"}),
        "closed_at": ({"value": issue_closed_at, "status": "resolved",
                       "source": "argument:issue_closed_at", "at": None}
                      if issue_closed_at else {"value": None, "status": "missing",
                                               "source": "argument:issue_closed_at", "at": None,
                                               "detail": "no issue close time given"}),
        "dispatch_bindings": ({"value": dict(dispatch_bindings), "status": "resolved",
                               "source": "argument:dispatch_bindings", "at": None}
                              if dispatch_bindings else {"value": None, "status": "missing",
                                                         "source": "argument:dispatch_bindings",
                                                         "at": None,
                                                         "detail": "no dispatch bindings given"}),
        "session_roots": {"value": roots, "status": "resolved",
                          "source": "argument:roots" if roots_given else "default_roots()",
                          "at": None},
    }


def final_diff_names(worktree, base):
    """`git diff --name-only <base>..HEAD`: the files the task actually changed, read-only.

    Same three states as `git_coverage`: no `--base` is `unverified` (not checked), an
    unreadable git or rev is `unavailable`, and only `measured` lists paths. `-z` keeps paths
    with spaces or newlines intact; `--no-ext-diff` keeps a user's diff driver out of it. No
    diff body is read and nothing is written.
    """
    unknown = {"status": "unverified", "base": base, "head": None, "diff_paths": [],
               "reason": "no --base given, so the final diff was not listed"}
    if not base:
        return unknown
    if str(base).startswith("-"):
        return {**unknown, "status": "unavailable",
                "reason": f"base {base!r} is an option, not a revision"}
    head = _git(worktree, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
    if head is None or head.returncode != 0:
        return {**unknown, "status": "unavailable",
                "reason": f"HEAD does not resolve to a commit in {worktree}"}
    base_rev = _git(worktree, ["rev-parse", "--verify", "--quiet", f"{base}^{{commit}}"])
    if base_rev is None or base_rev.returncode != 0:
        return {**unknown, "status": "unavailable",
                "reason": f"base {base!r} does not resolve to a commit in {worktree}"}
    diff = _git(worktree, ["diff", "--name-only", "-z", "--no-ext-diff",
                          f"{base_rev.stdout.strip()}..{head.stdout.strip()}"])
    if diff is None or diff.returncode != 0:
        return {**unknown, "status": "unavailable",
                "reason": "git diff failed for the base..HEAD range"}
    return {"status": "measured", "base": base, "head": head.stdout.strip(),
            "diff_paths": sorted(path for path in diff.stdout.split("\0") if path)}


def _abandoned_facts(worktree, base, sessions):
    """The `abandoned_file_edits` completeness entry: the final diff plus parse coverage.

    `edit_calls_with_targets` / `edit_calls_unresolved` count what the transcripts could
    state, so an empty pointer section is readable as "nothing abandoned" only when the diff
    was measured *and* the edits resolved - the two caveats `method.md` repeats.
    """
    facts = final_diff_names(worktree, base)
    with_targets = unresolved = 0
    for session in sessions:
        for call in session.get("tool_calls") or []:
            if call.get("kind") != "edit":
                continue
            if call.get("edit_paths") is None:
                unresolved += 1
            else:
                with_targets += 1
    return {**facts, "edit_calls_with_targets": with_targets,
            "edit_calls_unresolved": unresolved}


def build_facts(worktree, issue=None, roots=None, agents=AGENTS, thresholds=None, strict_intent=True,
                dispatch_bindings=None, base=None, issue_closed_at=None, inputs=None):
    roots_given = roots is not None
    roots = roots or default_roots()
    candidates, discovered = discover(roots, worktree, agents)
    sessions, gaps = [], []
    seen = set()
    for agent, path, meta in candidates:
        key = (agent, os.path.realpath(path))
        if key in seen:
            continue
        seen.add(key)
        try:
            if agent == "pi":
                session = parse_pi(path, issue=issue)
            elif agent == "agy":
                session = parse_agy(path, workspace=meta.get("workspace"), issue=issue)
            elif agent == "codebuddy":
                session = parse_codebuddy(path, issue=issue)
            else:
                session = parse_codex_rollout(path, agent, issue=issue)
        except (OSError, ValueError) as error:
            gaps.append({"kind": "unreadable_transcript", "agent": agent, "path": path, "error": str(error)})
            continue
        sessions.append(session)
    included, excluded = [], []
    for session in sessions:
        intent = resolve_intent(session, issue, dispatch_bindings)
        session["intent_match"] = intent["match"]
        session["intent_source"] = intent["source"]
        if strict_intent and issue and intent["match"] is False:
            excluded.append({"agent": session["agent"], "path": session["path"],
                             "session_id": session.get("session_id"),
                             "reason": "intent_mismatch", "intent_source": intent["source"],
                             "issue_refs": intent["issues"]})
            continue
        if issue and intent["match"] is None and intent["dispatched"]:
            # Neither counted as this issue nor silently dropped: say what is missing, and name the ids
            # a caller can bind explicitly.
            gaps.append({"kind": "intent_unverified", "agent": session["agent"],
                         "path": session["path"], "session_id": session.get("session_id"),
                         "task_id": intent.get("task_id"),
                         "dispatch_id": intent.get("dispatch_id"),
                         "detail": ("dispatched Worker whose Dispatch inbox text names no issue; "
                                    "bind it with --dispatch-binding <dispatch-or-task-id>=<issue>"
                                    + (" (inbox text exceeded the read budget)"
                                       if session.get("dispatch_text_truncated") else ""))})
        included.append(session)
    for session in included:
        for gap in session.get("gaps") or []:
            gaps.append({"agent": session["agent"], "path": session["path"], **gap})
    for entry in discovered:
        if entry.get("unbound"):
            gaps.append({"kind": "sessions_unbound", "agent": entry["agent"],
                         "count": entry["unbound"],
                         "detail": "no history.jsonl binding, so the worktree is unknown"})
        if entry.get("status") == "unreadable":
            # Discovery reported this at gate time too, but a store can fail between the two scans.
            # The gap is what stops the surviving subset from being reported as a complete total.
            gaps.append({"kind": "session_store_unreadable", "agent": entry.get("agent"),
                         "root": entry.get("root"), "error": entry.get("error"),
                         "detail": (f"{entry.get('error')}; sessions under this store could not be "
                                    "listed, so every total here is a lower bound")})
    issue_closed_at = _iso(issue_closed_at) if issue_closed_at else None
    input_records = inputs if inputs is not None else _argument_inputs(
        worktree, dispatch_bindings, base, issue_closed_at, roots, roots_given)
    coverage = git_coverage(worktree, base, session_windows(included), issue_closed_at)
    if gap := _coverage_gap(coverage, issue_closed_at):
        gaps.append(gap)
    abandoned = _abandoned_facts(worktree, base, included)
    tokens = _token_groups(included)
    orientation = orientation_index(worktree)
    blind = _blind_rules(included, orientation)
    verdict = _verdict(included, gaps, excluded)
    return {
        "schema_version": SCHEMA_VERSION,
        "issue": issue,
        "issue_closed_at": issue_closed_at,
        "worktree": os.path.abspath(worktree),
        "completeness": {
            "verdict": verdict,
            "gaps": sorted(gaps, key=lambda item: (item.get("agent") or "", item.get("kind") or "",
                                                   item.get("line") or 0)),
            "excluded_sessions": sorted(excluded, key=lambda item: (item["agent"], item["path"])),
            "discovered": discovered,
            "blind_rules": blind,
            "git_coverage": coverage,
            # The abandoned-edits check's inputs: the measured `base..HEAD` name list (or the
            # state that kept it from being listed) plus how many edit calls resolved targets.
            "abandoned_file_edits": abandoned,
            # Rules that can never fire because no transcript field carries their evidence;
            # declared so an empty section is not read as "no problem found".
            "unidentifiable_rules": [dict(rule) for rule in UNIDENTIFIABLE_RULES],
            # What the search rule could see: the symbol index the worktree carries, or why it could
            # not be read. Kept beside the gaps so a report can state the rule's actual reach.
            "orientation_index": {"path": orientation["path"], "status": orientation["status"],
                                  "symbols": len(orientation["symbols"])},
            # Where each of the five hand-entered inputs actually came from. `missing` and
            # `unavailable` are different answers and are never folded into an empty value.
            "inputs": input_records,
            "sessions": [{"agent": s["agent"], "session_id": s.get("session_id"),
                          "thread_source": s.get("thread_source"), "path": s["path"],
                          "sha256": s.get("sha256"), "bytes": s.get("bytes"),
                          "intent_match": s.get("intent_match"),
                          "intent_source": s.get("intent_source")} for s in included],
        },
        "summary_metrics": _summary(included),
        "token_usage_groups": tokens,
        "sessions": [_public_session(session) for session in included],
        "anomaly_pointers": anomaly_pointers(included, thresholds, orientation,
                                             worktree=worktree, abandoned=abandoned),
    }

FIELDS = ("total_tokens", "input", "cached_input", "output", "reasoning")


FAILURE_RULES = ("consecutive_tool_error", "repeated_failing_test")


def _blind_rules(sessions, orientation=None):
    """Rules that cannot fire because tool verdicts or attributable output text are absent.

    A blank error section is ambiguous between "nothing failed" and "nothing was readable"; this is
    what tells them apart, without pretending the session is defective.
    """
    blind = []
    for session in sessions:
        coverage = session.get("exit_code_coverage") or {}
        if session["agent"] == "agy" and coverage.get("results"):
            # This adapter stores no per-call output text, so every rule that reads a diagnostic the
            # tool printed is blind here, not just the glob marker.
            blind.append({"agent": session["agent"], "session_id": session.get("session_id"),
                          "rules": ["silent_check_skipped", *MARKER_RULES],
                          "results": coverage.get("results"),
                          "reason": "no per-call tool output text"})
        if coverage.get("results") and not coverage.get("with_verdict"):
            blind.append({"agent": session["agent"], "session_id": session.get("session_id"),
                          "rules": list(FAILURE_RULES), "results": coverage["results"],
                          "reason": "tool results state no exit code"})
        if orientation is not None and orientation.get("status") != "ok":
            # The rule reads the worktree's generated index; without one it cannot fire at all, and
            # that is a capability limit rather than a session with no blind searches.
            blind.append({"agent": session["agent"], "session_id": session.get("session_id"),
                          "rules": ["blind_symbol_search"],
                          "reason": f"{orientation.get('path')} is {orientation.get('status')}"})
        else:
            searches = [call for call in session.get("tool_calls") or []
                        if call.get("kind") == "search"]
            unannotated = [call for call in searches if not call.get("search_terms")]
            if unannotated:
                # One call whose pattern could not be read is enough to hide a blind search, so the
                # count is reported rather than "some searches had a pattern".
                blind.append({"agent": session["agent"], "session_id": session.get("session_id"),
                              "rules": ["blind_symbol_search"], "results": len(unannotated),
                              "reason": f"{len(unannotated)} of {len(searches)} search call(s) "
                                        "state no pattern argument"})
    return sorted(blind, key=lambda item: (item["agent"], item["session_id"] or ""))


def _token_groups(sessions):
    """One group per (agent, contract, counter semantics); a field is a sum only if every session
    reported it. A session that never reported usage still gets a group - with known False and null
    fields - because dropping it would read as "this agent used nothing"."""
    groups = {}
    for session in sessions:
        usage = session.get("usage") or {}
        key = (session["agent"], session["contract"], usage.get("counter_semantics"))
        group = groups.setdefault(key, {"agent": session["agent"], "contract": session["contract"],
                                        "counter_semantics": usage.get("counter_semantics"),
                                        "known": True, "sessions": 0, "cost_known": usage.get("cost_known"),
                                        "sums": {field: 0 for field in FIELDS},
                                        "unknown": {field: False for field in FIELDS},
                                        "cost_unknown": True})
        group["sessions"] += 1
        if not usage.get("known"):
            # One silent session makes the group's sum unknown: a total that omits it would read as
            # the group's own total.
            group["known"] = False
            for field in FIELDS:
                group["unknown"][field] = True
        else:
            for field in FIELDS:
                value = usage.get(field)
                if value is None:
                    group["unknown"][field] = True
                else:
                    group["sums"][field] += value
        if usage.get("cost_known") is not None:
            group["cost_unknown"] = False
            group["cost_known"] = usage["cost_known"]
    result = []
    for key in sorted(groups):
        group = groups[key]
        entry = {"agent": group["agent"], "contract": group["contract"],
                 "counter_semantics": group["counter_semantics"],
                 "known": group["known"], "sessions": group["sessions"],
                 "cost_known": None if group["cost_unknown"] else group["cost_known"]}
        for field in FIELDS:
            entry[field] = None if group["unknown"][field] else group["sums"][field]
        result.append(entry)
    return result


def _verdict(sessions, gaps, excluded):
    # Nothing found is "unavailable"; something found but not attributable to this issue is
    # "partial" - the transcripts exist, and calling that unavailable would hide them.
    if not sessions:
        # Nothing found is "unavailable"; something found but not attributable (excluded, or a store
        # holding unbound sessions) is "partial" - the difference matters to the analyst.
        return "partial" if (excluded or gaps) else "unavailable"
    if gaps or excluded:
        return "partial"
    if any(session.get("gaps") for session in sessions):
        return "partial"
    return "complete"


def _summary(sessions):
    tool_calls = {}
    for session in sessions:
        for kind, count in (session.get("tool_calls_by_kind") or {}).items():
            tool_calls[kind] = tool_calls.get(kind, 0) + count
    turns = [turn for session in sessions for turn in session.get("turns") or []]
    durations = [turn.get("duration_s") for turn in turns if turn.get("duration_s") is not None]
    first_edit = [session.get("calls_before_first_edit") for session in sessions
                  if session.get("calls_before_first_edit") is not None]
    return {
        "sessions_count": len(sessions),
        "total_turns": len(turns),
        "total_wall_seconds": round(sum(durations), 3) if durations else None,
        "max_turn_seconds": max(durations) if durations else None,
        "canonical_tool_calls": _sorted_counts(tool_calls),
        "calls_before_first_edit_max": max(first_edit) if first_edit else None,
        "agents_involved": sorted({session["agent"] for session in sessions}),
        "subagent_sessions": sum(1 for session in sessions if session.get("thread_source") == "subagent"),
        # Test cost has two axes the analyst compares separately: how many runs of each scope, and
        # how much wall time they took. A duration sum is reported only for calls whose paired result
        # record was found; the rest is counted, never added as 0.
        "test_scope": _test_scope(sessions),
        # A turn is not one unit across adapters (see `session_adapters.TURN_SEMANTICS`): count and
        # duration are comparable inside one agent only, and this is the field that says so.
        "turn_semantics_by_agent": {agent: TURN_SEMANTICS.get(agent)
                                    for agent in sorted({session["agent"] for session in sessions})},
    }


def _test_scope(sessions):
    counts = {FULL_SCOPE: 0, TARGETED_SCOPE: 0}
    unknown = 0
    seconds = {FULL_SCOPE: 0.0, TARGETED_SCOPE: 0.0}
    measured = {FULL_SCOPE: 0, TARGETED_SCOPE: 0}
    unmeasured = 0
    for session in sessions:
        for call in session.get("tool_calls") or []:
            if call.get("kind") != "test":
                continue
            scope = call.get("test_scope")
            if scope not in counts:
                unknown += 1
                continue
            counts[scope] += 1
            duration = _call_seconds(call)
            if duration is None:
                unmeasured += 1
            else:
                seconds[scope] += duration
                measured[scope] += 1
    return {"full": counts[FULL_SCOPE], "targeted": counts[TARGETED_SCOPE], "unknown": unknown,
            # `None`, not 0, when no call of that scope stated its duration: "nobody measured it"
            # and "it took no time" are different claims.
            "full_wall_seconds": round(seconds[FULL_SCOPE], 3) if measured[FULL_SCOPE] else None,
            "targeted_wall_seconds": (round(seconds[TARGETED_SCOPE], 3)
                                      if measured[TARGETED_SCOPE] else None),
            "calls_without_duration": unmeasured}


def _public_session(session):
    return {
        "agent": session["agent"],
        "contract": session["contract"],
        "session_id": session.get("session_id"),
        "record_id": session.get("record_id"),
        "declared_session_id": session.get("declared_session_id"),
        "parent_thread_id": session.get("parent_thread_id"),
        "thread_source": session.get("thread_source"),
        "cwd": session.get("cwd"),
        "workspace_roots": session.get("workspace_roots") or [],
        "path": session["path"],
        "sha256": session.get("sha256"),
        "bytes": session.get("bytes"),
        "first_at": session.get("first_at"),
        "last_at": session.get("last_at"),
        "provider_retry_waits": session.get("provider_retry_waits") or [],
        "intent_match": session.get("intent_match"),
        "intent_source": session.get("intent_source"),
        "turns": session.get("turns") or [],
        "tool_calls_by_kind": session.get("tool_calls_by_kind") or {},
        "first_edit_call": session.get("first_edit_call"),
        "calls_before_first_edit": session.get("calls_before_first_edit"),
        "usage": session.get("usage") or {},
        "exit_code_coverage": session.get("exit_code_coverage") or {},
        "gaps": session.get("gaps") or [],
    }

def _load_intake(path):
    """Read a `retrospective_intake.py` document; returns the parsed doc or an error string."""
    try:
        document = json.loads(Path(path).read_bytes())
    except (OSError, ValueError) as error:
        return None, f"--intake is not readable JSON: {error}"
    if not isinstance(document, dict) or document.get("kind") != "retrospective-intake" \
            or document.get("schema_version") != 1 or not isinstance(document.get("inputs"), dict):
        return None, "--intake is not a retrospective-intake document"
    for key in INPUT_KEYS:
        record = document["inputs"].get(key)
        if record is not None and (not isinstance(record, dict)
                                   or record.get("status") not in INPUT_STATUSES):
            return None, f"--intake input {key!r} is not a three-state record"
    return document, None


def _intake_path(record):
    """The filesystem path inside a resolved intake worktree record, or None."""
    path = record.get("path")
    if isinstance(path, str) and os.path.isabs(path):
        return path
    selector = record.get("value")
    if isinstance(selector, str) and "::" in selector:
        candidate = selector.split("::", 1)[1]
        if os.path.isabs(candidate):
            return candidate
    return None


def _missing_input(source, detail):
    return {"value": None, "status": "missing", "source": source, "at": None, "detail": detail}


def main(argv=None):
    parser = argparse.ArgumentParser(description="Extract deterministic facts from finished sessions.")
    parser.add_argument("--worktree", default=None,
                        help="worktree the issue was implemented in (or resolve it via --intake)")
    parser.add_argument("--issue", default=None, help="issue reference, e.g. 89 or acme/repo#89")
    parser.add_argument("--intake", default=None, metavar="PATH",
                        help="retrospective_intake.py document supplying resolved inputs")
    parser.add_argument("--root", action="append", default=[], metavar="AGENT=PATH",
                        help="override a store root (repeatable)")
    parser.add_argument("--agents", default=",".join(AGENTS))
    parser.add_argument("--dispatch-binding", action="append", default=[], metavar="ID=ISSUE",
                        help="bind a dispatched Worker's dispatch or task id to an issue (repeatable)")
    parser.add_argument("--base", default=None, metavar="SHA",
                        help="pinned baseline commit; compares commit times with session windows")
    parser.add_argument("--issue-closed-at", default=None, metavar="ISO",
                        help="issue closedAt from a read-only query; used to judge the coverage end")
    parser.add_argument("--out", default=None)
    parser.add_argument("--explain", action="store_true")
    args = parser.parse_args(argv)

    intake = None
    if args.intake:
        intake, intake_error = _load_intake(args.intake)
        if intake_error:
            return _usage_error(intake_error)
    intake_inputs = (intake or {}).get("inputs") or {}

    def irec(key):
        record = intake_inputs.get(key)
        return record if isinstance(record, dict) else None

    roots = default_roots()
    for item in args.root:
        if "=" not in item:
            parser.error("--root expects AGENT=PATH")
        agent, path = item.split("=", 1)
        if agent not in CONTRACTS:
            parser.error(f"unsupported agent {agent!r}; children of M1 S1: {', '.join(AGENTS)}")
        roots[agent] = path
    agents = tuple(item.strip() for item in args.agents.split(",") if item.strip())
    unknown = [agent for agent in agents if agent not in CONTRACTS]
    if unknown:
        return _usage_error(f"unsupported agent(s): {', '.join(unknown)}")
    bindings = {}
    for item in args.dispatch_binding:
        key, _, value = item.partition("=")
        if not key.strip() or not value.strip():
            return _usage_error(f"--dispatch-binding expects ID=ISSUE, got {item!r}")
        bindings[key.strip()] = value.strip()

    # Provenance for the five inputs. An explicit flag always wins over the intake document; an
    # intake record that is `missing` or `unavailable` is carried through unchanged, because those
    # are answers, not empty values to fill in.
    inputs = {}

    issue = args.issue
    if issue is None and intake is not None and type(intake.get("issue")) is int:
        issue = str(intake["issue"])

    worktree = args.worktree
    wt = irec("worktree")
    if worktree:
        inputs["worktree"] = {"value": os.path.realpath(worktree), "status": "resolved",
                              "source": "cli:--worktree", "at": None}
    elif wt is not None and wt.get("status") == "resolved":
        candidate = _intake_path(wt)
        if candidate and os.path.isdir(candidate):
            worktree = candidate
            inputs["worktree"] = {"value": os.path.realpath(candidate), "status": "resolved",
                                  "source": f"intake:{wt.get('source')}", "at": wt.get("at"),
                                  "selector": wt.get("value")}
        else:
            inputs["worktree"] = {**wt, "status": "unavailable",
                                  "detail": ("the intake-resolved worktree path is not a "
                                             f"directory now: {candidate}")}
    elif wt is not None:
        inputs["worktree"] = wt
    else:
        inputs["worktree"] = _missing_input("cli:--worktree", "no --worktree and no intake document")
    if not worktree:
        return _usage_error("--worktree is required (or resolved through --intake)")

    base = args.base
    pinned = irec("pinned_sha")
    if base:
        inputs["pinned_sha"] = {"value": base, "status": "resolved",
                                "source": "cli:--base", "at": None}
    elif pinned is not None and pinned.get("status") == "resolved" \
            and isinstance(pinned.get("value"), str) and pinned["value"].strip():
        base = pinned["value"].strip()
        inputs["pinned_sha"] = {**pinned, "source": f"intake:{pinned.get('source')}"}
    elif pinned is not None:
        inputs["pinned_sha"] = pinned
    else:
        inputs["pinned_sha"] = _missing_input("cli:--base", "no baseline given")

    db = irec("dispatch_bindings")
    intake_map = db.get("value") if db is not None and db.get("status") == "resolved" \
        and isinstance(db.get("value"), dict) else {}
    merged = dict(intake_map)
    merged.update(bindings)
    if merged:
        sources = []
        if intake_map:
            sources.append(f"intake:{db.get('source')}")
        if bindings:
            sources.append("cli:--dispatch-binding")
        inputs["dispatch_bindings"] = {"value": merged, "status": "resolved",
                                       "source": "+".join(sources),
                                       "at": db.get("at") if intake_map else None}
        bindings = merged
    elif db is not None:
        inputs["dispatch_bindings"] = db
    else:
        inputs["dispatch_bindings"] = _missing_input(
            "cli:--dispatch-binding", "no dispatch bindings given")

    closed_rec = irec("closed_at")
    closed_at = None
    if args.issue_closed_at:
        closed_at = _iso(args.issue_closed_at)
        if closed_at is None:
            return _usage_error(
                f"--issue-closed-at expects an ISO timestamp, got {args.issue_closed_at!r}")
        inputs["closed_at"] = {"value": closed_at, "status": "resolved",
                               "source": "cli:--issue-closed-at", "at": None}
    elif closed_rec is not None and closed_rec.get("status") == "resolved" \
            and isinstance(closed_rec.get("value"), str):
        closed_at = _iso(closed_rec["value"])
        if closed_at is None:
            inputs["closed_at"] = {**closed_rec, "status": "unavailable",
                                   "detail": "the intake closedAt is not a readable ISO timestamp"}
        else:
            inputs["closed_at"] = {**closed_rec, "source": f"intake:{closed_rec.get('source')}"}
    elif closed_rec is not None:
        # `missing`, `unavailable`, or resolved-with-null (the issue is open): all are answers.
        inputs["closed_at"] = closed_rec
    else:
        inputs["closed_at"] = _missing_input("cli:--issue-closed-at", "no issue close time given")

    roots_rec = irec("session_roots")
    if args.root:
        inputs["session_roots"] = {"value": roots, "status": "resolved",
                                   "source": "cli:--root", "at": None}
    elif roots_rec is not None and roots_rec.get("status") == "resolved" \
            and isinstance(roots_rec.get("value"), dict):
        adopted = roots_rec["value"]
        if not all(isinstance(agent, str) and agent in CONTRACTS
                   and isinstance(path, str) and path for agent, path in adopted.items()):
            return _usage_error("--intake session_roots is not a usable AGENT=PATH map")
        roots = dict(adopted)
        inputs["session_roots"] = {"value": roots, "status": "resolved",
                                   "source": f"intake:{roots_rec.get('source')}",
                                   "at": roots_rec.get("at")}
    else:
        inputs["session_roots"] = {"value": roots, "status": "resolved",
                                   "source": "default_roots()", "at": None}

    # Without --intake every value arrived as an argument, so `build_facts` records the same
    # `argument:*` provenance the automation entry point produces — the two must stay byte-identical
    # for the skip-recorded digest to match a report either one wrote.
    facts = build_facts(worktree, issue=issue, roots=roots, agents=agents,
                        dispatch_bindings=bindings or None, base=base,
                        issue_closed_at=closed_at, inputs=inputs if intake is not None else None)
    coverage = facts["completeness"]["git_coverage"]
    if base and coverage["status"] == "unavailable":
        # Asking for coverage and not getting it is a usage error, not an unverified verdict a
        # reader has to notice in the JSON.
        return _usage_error(f"commit coverage could not be measured: {coverage.get('reason')}")
    text = json.dumps(facts, ensure_ascii=False, indent=2, sort_keys=True)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as sink:
            sink.write(text + "\n")
    if args.explain:
        summary = facts["summary_metrics"]
        print(f"worktree: {facts['worktree']}")
        print(f"verdict: {facts['completeness']['verdict']}  sessions: {summary['sessions_count']}  "
              f"turns: {summary['total_turns']}")
        print("kinds: " + ", ".join(f"{k}={v}" for k, v in summary["canonical_tool_calls"].items()))
        print(f"git coverage: {_coverage_text(coverage)}")
        print(f"orientation index: {facts['completeness']['orientation_index']['path']} "
              f"({facts['completeness']['orientation_index']['status']}, "
              f"{facts['completeness']['orientation_index']['symbols']} symbols)")
        scope = summary["test_scope"]
        print(f"test scope: full={scope['full']} targeted={scope['targeted']} "
              f"unknown={scope['unknown']}")
        for gap in facts["completeness"]["gaps"]:
            print(f"gap: {gap.get('agent')} {gap.get('kind')} line={gap.get('line')}")
        for pointer in facts["anomaly_pointers"]:
            print(f"pointer: {pointer['trigger_rule']} {pointer['agent']} line {pointer['line_start']} "
                  f"({pointer['summary']})")
    if not args.out and not args.explain:
        print(text)
    return 0


def _usage_error(message):
    print(f"error: {message}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
