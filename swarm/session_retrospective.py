"""Turn finished agent sessions into deterministic facts, not opinions.

Why this module exists: a task leaves transcripts on the machine that ran it - one store per agent,
one schema per store - and the useful facts (how long the turns took, where the idle gaps were, how
much of the work was orientation, how many tokens each agent actually billed) are cheap to compute
and expensive to eyeball. Reading a 600 KB JSONL into a model and asking it to count is how you get
confident but wrong numbers. So this module only counts, and it counts from the raw bytes.

What it does NOT do: judge. No finding, no root cause, no proposal - those belong to the review
Skill, which reads this module's output plus the pointers it emits. The split is deliberate: facts
must be reproducible by re-running a command; judgements may not be.

Three rules that decide most of the code below:

* **Unknown is never zero.** A missing store, an absent field, an unverified counter is reported as
  ``null`` / ``partial`` / ``unverifiable`` - never as ``0``. A session we could not find is a gap,
  not a fast session.
* **Tokens are cumulative or incremental depending on the field.** ``codex-ark`` / ``trae`` write a
  running total next to the per-response delta, and ``trae`` additionally repeats the running total
  per model. Summing the running total inflates the number several-fold (measured: 762,482 ->
  5,794,089 on one 200 s session). Every adapter therefore names its counter semantics explicitly.
* **A working directory is a candidate, not a match.** One worktree hosts several sessions (implement,
  review, deliver) and a subagent's ``cwd`` may be a subdirectory. Membership is decided by
  ``session_meta`` roots, and intent by the issue reference in the user-side text.

Contract: ``build_facts()`` returns a JSON-serialisable dict and never raises for bad input; the CLI
prints it (exit 0) or a short human summary. Exit 2 is a usage error only.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import stat
import sys
from datetime import datetime, timezone

SCHEMA_VERSION = 1

# Types the adapters read plus types that are known but carry no fact we need. A type outside both
# sets is a gap, not silence: `custom_tool_call` was once such a surprise (4k records dropped).
KNOWN_PI_RECORDS = frozenset({"session", "model_change", "thinking_level_change", "custom",
                              "message", "session_info"})
KNOWN_ROLLOUT_RECORDS = frozenset({"session_meta", "event_msg", "response_item", "world_state",
                                   "turn_context", "token_usage_record", "compacted",
                                   "inter_agent_communication_metadata",
                                   "trae_retained_context_checkpoint"})
KNOWN_RESPONSE_ITEMS = frozenset({"message", "function_call", "function_call_output",
                                  "custom_tool_call", "custom_tool_call_output", "agent_message",
                                  "reasoning", "trae_extra_info"})
KNOWN_EVENT_MESSAGES = frozenset({"item_completed", "token_count", "thread_settings_applied",
                                  "task_started", "task_complete", "turn_aborted"})

AGENTS = ("trae", "pi", "codex-ark")
CONTRACTS = {
    "trae": "trae-jsonl-rollout-v1",
    "pi": "pi-transcript-v3",
    "codex-ark": "codex-jsonl-v1",
}

# --- canonical tool taxonomy -------------------------------------------------------------
SHELL_TOOLS = frozenset({"bash", "exec_command", "run_command", "shell", "terminal"})
EDIT_TOOLS = frozenset({"edit", "write", "edit_file", "write_file", "apply_patch", "multi_edit",
                        "replace", "notebookedit"})
READ_TOOLS = frozenset({"read", "read_file", "view_file", "cat", "readmultiple"})
SEARCH_TOOLS = frozenset({"grep", "rg", "glob", "find_by_name", "fast_search", "search_web",
                          "grepsearch", "globsearch"})
ORCHESTRATION_TOOLS = frozenset({"agent", "task", "invoke_subagent", "send_message", "sendmessage",
                                 "swarm", "manage_task", "manage_subagents", "run_workflow"})
# A redirect that writes a file. `2>&1` and `>&2` are plumbing, not edits; ignoring that difference
# turned a delivery session with zero file writes into "8 edits" in the first pass.
FILE_REDIRECT = re.compile(r"(?<![0-9&])>{1,2}\s*(?![&\s])")
TEST_HINTS = ("run_blast.sh", "run_offline.sh", "-m unittest", "-m pytest", "vitest ")

SEARCH_COMMANDS = frozenset({"grep", "egrep", "fgrep", "rg", "ag", "ack", "fd", "fdfind", "find"})
READ_COMMANDS = frozenset({"cat", "sed", "head", "tail", "nl", "ls", "stat", "readlink", "sha256sum",
                           "wc", "diff", "file", "jq", "echo", "printf", "which", "type"})
MUTATE_COMMANDS = frozenset({"mkdir", "cp", "mv", "rm", "touch", "tee", "truncate", "chmod"})
GIT_READ_SUBCOMMANDS = frozenset({"show", "diff", "status", "log", "ls-files", "rev-parse", "grep",
                                  "blame", "describe", "cat-file", "branch"})
GIT_MUTATE_SUBCOMMANDS = frozenset({"apply", "restore", "revert", "commit", "merge", "rebase",
                                    "cherry-pick", "stash"})
GIT_REMOTE_SUBCOMMANDS = frozenset({"push", "fetch", "pull", "remote", "tag"})
ORCHESTRATION_HINTS = ("orca worktree", "orca orchestration", "orca terminal", "orca incident",
                       "rpc.py", "start-grant", "coordinator_launch", "worker-show", "gh pr ",
                       "gh issue ")


def classify_tool(name, arguments):
    """Map one tool call to one canonical kind. Never guesses an unknown tool into a known one."""
    tool = (name or "").strip().lower()
    if tool in ORCHESTRATION_TOOLS:
        return "orchestration"
    if tool in SEARCH_TOOLS:
        return "search"
    if tool in READ_TOOLS:
        return "read"
    if tool in EDIT_TOOLS:
        return "edit"
    if tool not in SHELL_TOOLS:
        return "exec_other"
    command = arguments.get("command") or arguments.get("cmd") or ""
    if not isinstance(command, str) or not command.strip():
        return "exec_other"
    kinds = [_classify_segment(segment) for segment in _segments(command)]
    for kind in ("orchestration", "test", "edit", "search", "read"):
        if kind in kinds:
            return kind
    return "exec_other"


def _segments(command):
    for segment in re.split(r"&&|\|\||;|\n|\|", command):
        segment = segment.strip()
        if segment and not re.fullmatch(r"cd\s+\S+", segment):
            yield segment


def _classify_segment(segment):
    raw_head = segment.split()[0]
    head = raw_head.strip("'\"")
    if "/" in head:
        head = os.path.basename(head.rstrip("/"))
    rest = segment[len(raw_head):]
    if head in SEARCH_COMMANDS or head.endswith("fast_search.py"):
        return "search"
    if head == "git":
        return _classify_git(rest)
    if head in ("pytest", "vitest", "unittest") or any(hint in segment for hint in TEST_HINTS):
        return "test"
    if head in ("gh", "orca") or any(hint in segment for hint in ORCHESTRATION_HINTS):
        return "orchestration"
    if head in MUTATE_COMMANDS or FILE_REDIRECT.search(segment) or (head == "sed" and " -i" in segment):
        return "edit"
    if head in READ_COMMANDS:
        return "read"
    return "exec_other"


def _classify_git(rest):
    sub = (rest.split() or [""])[0]
    if sub in GIT_READ_SUBCOMMANDS:
        return "read"
    if sub in GIT_MUTATE_SUBCOMMANDS:
        return "edit"
    if sub in GIT_REMOTE_SUBCOMMANDS:
        return "orchestration"
    if sub == "checkout" and "--" in rest:
        return "edit"
    return "read"


# --- safe file access --------------------------------------------------------------------
def _read_lines(path):
    """Read a regular file line by line with O_NOFOLLOW|O_NONBLOCK; refuse anything else."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("not a regular file")
        data = source.read()
    return data.splitlines()


def file_sha256(path):
    digest = hashlib.sha256()
    for line in _read_lines(path):
        digest.update(line)
        digest.update(b"\n")
    return digest.hexdigest()


def prefix_sha256(path, line_count):
    digest = hashlib.sha256()
    for index, line in enumerate(_read_lines(path), 1):
        if index > line_count:
            break
        digest.update(line)
        digest.update(b"\n")
    return digest.hexdigest()


def _iso(value):
    """Normalise a timestamp, or None. Epoch values may be seconds or milliseconds; a bad value is
    None (the caller reports a gap) rather than an exception that would drop the whole session."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        if value != value or value <= 0:  # NaN or non-positive
            return None
        seconds = value / 1000.0 if value >= 1e11 else float(value)
        try:
            return datetime.fromtimestamp(seconds, tz=timezone.utc).isoformat().replace("+00:00", "Z")
        except (OverflowError, OSError, ValueError):
            return None
    text = str(value).strip()
    if not text:
        return None
    candidate = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        return datetime.fromisoformat(candidate).astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except ValueError:
        return None


def _seconds(later, earlier):
    if not later or not earlier:
        return None
    try:
        left = datetime.fromisoformat(later.replace("Z", "+00:00"))
        right = datetime.fromisoformat(earlier.replace("Z", "+00:00"))
    except ValueError:
        return None
    return round((left - right).total_seconds(), 3)


def _as_dict(value):
    return value if isinstance(value, dict) else {}


def _json_arg(value):
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except (ValueError, TypeError):
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return value if isinstance(value, dict) else {}


def _exit_code(text):
    """Process exit code out of a tool output, or None when the output does not state one."""
    if not isinstance(text, str):
        return None
    match = re.search(r'(?i)(?:process exited with code|exited with code|exit\s*code\s*:?|exit=|"exit_code"\s*:)\s*(-?\d+)', text)
    if match:
        return int(match.group(1))
    return None


def _user_text(text):
    return text if isinstance(text, str) else ""


# --- session adapters --------------------------------------------------------------------
def parse_pi(path, issue=None):
    """pi v3: one JSON object per line, id/parentId chain, per-message usage."""
    raw = _read_lines(path)
    session = {"agent": "pi", "contract": CONTRACTS["pi"], "path": path, "bytes": _bytes(path),
               "sha256": file_sha256(path), "gaps": []}
    records = []
    for index, line in enumerate(raw, 1):
        try:
            records.append((index, json.loads(line)))
        except ValueError:
            session["gaps"].append({"kind": "malformed_line", "line": index})
    if not records:
        session["gaps"].append({"kind": "empty_transcript"})
        return _finish(session)
    header = _as_dict(records[0][1])
    if header.get("type") != "session":
        session["gaps"].append({"kind": "missing_session_header"})
    session.update({
        "session_id": header.get("id"),
        "parent_thread_id": None,
        "thread_source": "user",
        "cwd": header.get("cwd"),
        "workspace_roots": [header["cwd"]] if header.get("cwd") else [],
        "first_at": _iso(header.get("timestamp")),
    })
    if header.get("version") not in (3, None) and isinstance(header.get("version"), int) and header["version"] < 3:
        session["gaps"].append({"kind": "unsupported_version", "version": header["version"]})
    known_ids = {str(rec.get("id")) for _, rec in records if rec.get("id")}
    turns, calls, tools = [], [], {}
    usage = {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0, "total": 0}
    usage_seen = False
    cost_known = None
    user_text = []
    first_edit = None
    current_turn = None
    last_at = None
    unknown_records = {}
    results = verdicts = 0
    for index, record in records:
        kind = record.get("type")
        if record.get("parentId") and record["parentId"] not in known_ids:
            session["gaps"].append({"kind": "broken_parent_link", "line": index,
                                    "id": record.get("id")})
        if record.get("timestamp"):
            last_at = _iso(record["timestamp"])
        if kind not in KNOWN_PI_RECORDS:
            unknown_records[kind or "<missing>"] = unknown_records.get(kind or "<missing>", 0) + 1
            continue
        if kind != "message":
            continue
        message = _as_dict(record.get("message"))
        role = message.get("role")
        if role == "user":
            current_turn = {"index": len(turns) + 1, "started_at": _iso(record.get("timestamp")),
                            "ended_at": None, "duration_s": None, "ttft_s": None,
                            "line": index}
            turns.append(current_turn)
            user_text.extend(_content_texts(message.get("content")))
        elif role == "assistant" and current_turn is not None:
            current_turn["ended_at"] = _iso(record.get("timestamp"))
        if role == "toolResult":
            results += 1
            call = _as_dict(message.get("toolResult"))
            code = _exit_code(_content_texts(message.get("content")))
            verdicts += code is not None
            if call.get("toolCallId") or message.get("toolCallId"):
                for entry in reversed(calls):
                    if entry["call_id"] == (call.get("toolCallId") or message.get("toolCallId")):
                        entry["exit_code"] = code
                        entry["ok"] = None if code is None else code == 0
                        break
        if role == "assistant":
            usage_block = _as_dict(message.get("usage"))
            if usage_block:
                usage_seen = True
                for key in ("input", "output", "cacheRead", "cacheWrite", "reasoning"):
                    usage[key] += usage_block.get(key) or 0
                # pi's own total already excludes `reasoning`; recomputing it here would count the
                # same tokens twice and make this group incomparable with the streaming counters.
                usage["total"] += usage_block.get("totalTokens") or (
                    (usage_block.get("input") or 0) + (usage_block.get("output") or 0) +
                    (usage_block.get("cacheRead") or 0) + (usage_block.get("cacheWrite") or 0))
                cost = _as_dict(usage_block.get("cost"))
                if "totalFromProvider" in cost:
                    cost_known = bool(cost["totalFromProvider"])
        for part in _content_parts(message.get("content")):
            if part.get("type") != "toolCall":
                continue
            canonical = classify_tool(part.get("name"), _json_arg(part.get("arguments")))
            tools[canonical] = tools.get(canonical, 0) + 1
            argument = _json_arg(part.get("arguments"))
            calls.append({"line": index, "index": len(calls) + 1, "kind": canonical,
                          "name": part.get("name"), "call_id": part.get("id"),
                          "command": _command_key(argument.get("command") or argument.get("cmd")),
                          "timestamp": _iso(record.get("timestamp")),
                          "exit_code": None, "ok": None})
            if canonical == "edit" and first_edit is None:
                first_edit = len(calls)
    for turn in turns:
        turn["duration_s"] = _seconds(turn["ended_at"], turn["started_at"])
    for record_type, count in sorted(unknown_records.items()):
        session["gaps"].append({"kind": "unknown_record_type", "record_type": record_type,
                                "count": count})
    session.update({
        "turns": turns, "tool_calls": calls, "tool_calls_by_kind": _sorted_counts(tools),
        "first_edit_call": first_edit,
        "calls_before_first_edit": (first_edit - 1) if first_edit else None,
        "exit_code_coverage": {"results": results, "with_verdict": verdicts},
        "usage": {
            "known": usage_seen,
            "counter_semantics": "per_response_delta",
            "total_tokens": (usage["total"] if usage_seen else None),
            "input": usage["input"] if usage_seen else None,
            "cached_input": usage["cacheRead"] if usage_seen else None,
            "output": usage["output"] if usage_seen else None,
            "reasoning": usage["reasoning"] if usage_seen else None,
            "cost_known": cost_known,
        },
        "user_text": " ".join(user_text),
        "last_at": last_at,
    })
    return _finish(session, issue=issue)


def parse_codex_rollout(path, agent, issue=None):
    """codex-ark and trae share one envelope: {timestamp, ordinal, type, payload}.

    They are not the same store though - trae adds `_trae_batch` and groups tokens per model - so the
    caller names the agent and the differences are handled here instead of guessed from the payload.
    """
    raw = _read_lines(path)
    session = {"agent": agent, "contract": CONTRACTS[agent], "path": path, "bytes": _bytes(path),
               "sha256": file_sha256(path), "gaps": []}
    records = []
    for index, line in enumerate(raw, 1):
        try:
            records.append((index, json.loads(line)))
        except ValueError:
            session["gaps"].append({"kind": "malformed_line", "line": index})
    if not records:
        session["gaps"].append({"kind": "empty_transcript"})
        return _finish(session)
    meta = _as_dict(_as_dict(records[0][1]).get("payload"))
    if records[0][1].get("type") != "session_meta":
        session["gaps"].append({"kind": "missing_session_meta", "line": records[0][0]})
    source = meta.get("source")
    spawn = _as_dict(_as_dict(_as_dict(source).get("subagent")).get("thread_spawn"))
    session.update({
        # A trae/codex-ark subagent rollout carries its parent's id in `session_id` and its own in
        # `id`; keying the session by `session_id` would make two sessions share one identity and
        # would make the parent lookup in `_handoff_gap` match the wrong file.
        "session_id": meta.get("id") or meta.get("session_id"),
        "declared_session_id": meta.get("session_id"),
        "record_id": meta.get("id"),
        "parent_thread_id": spawn.get("parent_thread_id"),
        "thread_source": meta.get("thread_source") or ("subagent" if spawn else "user"),
        "cwd": meta.get("cwd"),
        "workspace_roots": [root for root in (meta.get("runtime_workspace_roots") or []) if root],
        "originator": meta.get("originator"),
        "first_at": _iso(_as_dict(records[0][1]).get("timestamp")),
    })
    if not session["cwd"] and not session["workspace_roots"]:
        session["gaps"].append({"kind": "missing_workspace_binding"})
    turns, calls, tools = [], [], {}
    user_text = []
    first_edit = None
    current_turn = None
    last_at = None
    usage_snapshot = None
    usage_per_response = 0
    usage_seen = False
    unknown_records = {}
    results = verdicts = 0
    for index, record in records:
        payload = _as_dict(record.get("payload"))
        stream = (record.get("type"), payload.get("type"))
        known = (stream[0] in KNOWN_ROLLOUT_RECORDS and
                 (stream[0] != "response_item" or stream[1] in KNOWN_RESPONSE_ITEMS) and
                 (stream[0] != "event_msg" or stream[1] in KNOWN_EVENT_MESSAGES))
        if not known:
            key = f"{stream[0]}/{stream[1]}"
            unknown_records[key] = unknown_records.get(key, 0) + 1
            continue
        if record.get("timestamp"):
            last_at = _iso(record["timestamp"])
        if stream == ("event_msg", "task_started"):
            current_turn = {"index": len(turns) + 1, "turn_id": payload.get("turn_id"),
                            "started_at": _iso(payload.get("started_at") or record.get("timestamp")),
                            "ended_at": None, "duration_s": None, "ttft_s": None,
                            "line": index}
            turns.append(current_turn)
        elif stream == ("event_msg", "task_complete"):
            if current_turn is None:
                session["gaps"].append({"kind": "turn_without_start", "line": index})
                duration = payload.get("duration_ms")
                ended = _iso(payload.get("completed_at") or record.get("timestamp"))
                started = None
                if duration is not None and ended:
                    start_epoch = (datetime.fromisoformat(ended.replace("Z", "+00:00")).timestamp()
                                   - duration / 1000.0)
                    started = _iso(start_epoch)
                current_turn = {"index": len(turns) + 1, "turn_id": payload.get("turn_id"),
                                "started_at": started, "ended_at": ended, "duration_s": None,
                                "ttft_s": None, "line": index}
                turns.append(current_turn)
            if current_turn is not None:
                current_turn["turn_id"] = payload.get("turn_id") or current_turn.get("turn_id")
                current_turn["ended_at"] = _iso(payload.get("completed_at") or record.get("timestamp"))
                if payload.get("duration_ms") is not None:
                    current_turn["duration_s"] = round(payload["duration_ms"] / 1000.0, 3)
                if payload.get("time_to_first_token_ms") is not None:
                    current_turn["ttft_s"] = round(payload["time_to_first_token_ms"] / 1000.0, 3)
        elif stream == ("event_msg", "token_count"):
            info = _as_dict(payload.get("info"))
            total = _as_dict(info.get("total_token_usage"))
            if total:
                usage_seen = True
                usage_snapshot = total
            last = _as_dict(info.get("last_token_usage"))
            if last:
                usage_per_response += last.get("total_tokens") or 0
        elif record.get("type") == "token_usage_record":
            # trae repeats the running total per model; a running total is not an increment.
            if agent == "trae":
                thread = _as_dict(payload.get("thread_token_usage"))
                if thread:
                    usage_seen = True
                    usage_snapshot = thread
            per_response = _as_dict(payload.get("usage"))
            if per_response:
                usage_seen = True
                usage_per_response += per_response.get("total_tokens") or 0
        elif stream == ("event_msg", "turn_aborted"):
            ended = _iso(record.get("timestamp"))
            session["gaps"].append({"kind": "turn_aborted", "line": index})
            if current_turn is not None and current_turn.get("ended_at") is None:
                current_turn["ended_at"] = ended
            current_turn = None
        elif stream == ("response_item", "custom_tool_call"):
            # Codex Ark's scripted tool channel (`exec`, `SendMessage`, ...): 4k+ records in one
            # corpus. Reading only `function_call` silently drops that traffic.
            inner_calls = _custom_call_kinds(payload.get("name"), payload.get("input"))
            inner_commands = _custom_call_commands(payload.get("input"))
            for position, (inner_name, canonical) in enumerate(inner_calls):
                tools[canonical] = tools.get(canonical, 0) + 1
                calls.append({"line": index, "index": len(calls) + 1, "kind": canonical,
                              "name": inner_name,
                              "call_id": (payload.get("call_id") or payload.get("id")) if position == 0 else None,
                              "command": inner_commands[position] if position < len(inner_commands) else None,
                              "timestamp": _iso(record.get("timestamp")),
                              "exit_code": None, "ok": None})
                if canonical == "edit" and first_edit is None:
                    first_edit = len(calls)
        elif stream == ("response_item", "agent_message"):
            # Agent-to-agent traffic is orchestration; without it the dispatch cost disappears.
            tools["orchestration"] = tools.get("orchestration", 0) + 1
            calls.append({"line": index, "index": len(calls) + 1, "kind": "orchestration",
                          "name": "agent_message", "call_id": payload.get("id"),
                          "exit_code": None, "ok": None})
        elif stream == ("response_item", "function_call"):
            canonical = classify_tool(payload.get("name"), _json_arg(payload.get("arguments")))
            tools[canonical] = tools.get(canonical, 0) + 1
            argument = _json_arg(payload.get("arguments"))
            call = {"line": index, "index": len(calls) + 1, "kind": canonical,
                    "name": payload.get("name"), "call_id": payload.get("call_id") or payload.get("id"),
                    "command": _command_key(argument.get("command") or argument.get("cmd")),
                    "timestamp": _iso(record.get("timestamp")),
                    "exit_code": None, "ok": None}
            calls.append(call)
            if canonical == "edit" and first_edit is None:
                first_edit = len(calls)
        elif stream in (("response_item", "function_call_output"),
                        ("response_item", "custom_tool_call_output")):
            output = payload.get("output")
            if isinstance(output, list):
                output = " ".join(_content_texts(output))
            results += 1
            code = _exit_code(output)
            verdicts += code is not None
            if calls and code is not None:
                for call in reversed(calls):
                    if call["call_id"] == (payload.get("call_id") or payload.get("id")):
                        call["exit_code"] = code
                        call["ok"] = code == 0
                        break
        elif stream == ("response_item", "message") and payload.get("role") == "user":
            user_text.extend(_content_texts(payload.get("content")))
    for turn in turns:
        if turn["duration_s"] is None:
            turn["duration_s"] = _seconds(turn["ended_at"], turn["started_at"])
    if current_turn is not None and current_turn.get("ended_at") is None:
        session["gaps"].append({"kind": "open_turn", "line": current_turn.get("line")})
    for record_type, count in sorted(unknown_records.items()):
        session["gaps"].append({"kind": "unknown_record_type", "record_type": record_type,
                                "count": count})
    session.update({
        "turns": turns, "tool_calls": calls, "tool_calls_by_kind": _sorted_counts(tools),
        "first_edit_call": first_edit,
        "calls_before_first_edit": (first_edit - 1) if first_edit else None,
        "exit_code_coverage": {"results": results, "with_verdict": verdicts},
        "usage": {
            "known": usage_seen,
            "counter_semantics": "cumulative_thread_snapshot",
            "total_tokens": _snapshot_total(usage_snapshot) if usage_seen else None,
            "input": usage_snapshot.get("input_tokens") if usage_snapshot else None,
            "cached_input": usage_snapshot.get("cached_input_tokens") if usage_snapshot else None,
            "output": usage_snapshot.get("output_tokens") if usage_snapshot else None,
            "reasoning": usage_snapshot.get("reasoning_output_tokens") if usage_snapshot else None,
            "per_response_total": usage_per_response if usage_seen else None,
            "cost_known": False if agent == "trae" else None,
        },
        "user_text": " ".join(user_text),
        "last_at": last_at,
    })
    return _finish(session, issue=issue)


TOOLS_CALL = re.compile(r"tools\.([A-Za-z_][A-Za-z0-9_]*)\(")
CMD_IN_TEXT = re.compile(r'"cmd"\s*:\s*"((?:[^"\\]|\\.)*)"')


def _command_key(command):
    """Normalise a shell command so the same work maps to the same key: drop `cd` prefixes, collapse
    whitespace. The preview is kept on the call (truncated) as evidence, the key only for grouping."""
    if not isinstance(command, str) or not command.strip():
        return None
    text = re.sub(r"\s+", " ", command).strip()
    text = re.sub(r"^(?:cd \S+ && )+", "", text)
    # The same test run is the same work even when the output filter changed: in the measured case the
    # second run differed only by `| tail -8` vs `| grep -E "^(OK"`, because the first output was
    # truncated. Keep the invocation, drop its plumbing - but only for runners, so two greps with
    # different patterns stay two different commands.
    runner = (text.split("|")[0].split(";")[0].strip())
    if any(hint in runner for hint in TEST_HINTS) or runner.split()[:1] and runner.split()[0] in ("pytest", "vitest"):
        return runner[:400]
    return text[:400]


def _custom_call_commands(text):
    text = text if isinstance(text, str) else ""
    found = []
    for match in TOOLS_CALL.finditer(text):
        command = CMD_IN_TEXT.search(text[match.end():match.end() + 600])
        found.append(_command_key(command.group(1).encode().decode("unicode_escape", "ignore"))
                     if command else None)
    return found


def _custom_call_kinds(name, text):
    """`custom_tool_call.input` is a script that calls `tools.<Name>(...)`; the useful tools are the
    inner ones (`exec_command`, `apply_patch`, `SendMessage`), not the wrapper `exec`. A script that
    runs three commands is three calls - counting the wrapper once would understate the work."""
    text = text if isinstance(text, str) else ""
    found = []
    for match in TOOLS_CALL.finditer(text):
        inner = match.group(1)
        arguments = {}
        command = CMD_IN_TEXT.search(text[match.end():match.end() + 600])
        if command:
            arguments["command"] = command.group(1).encode().decode("unicode_escape", "ignore")
        found.append((inner.lower(), classify_tool(inner, arguments)))
    if not found:
        return [((name or "").lower(), classify_tool(name, {}))]
    return found


def _snapshot_total(snapshot):
    if not snapshot:
        return None
    return snapshot.get("total_tokens")


def _content_parts(content):
    if isinstance(content, list):
        return [part for part in content if isinstance(part, dict)]
    return []


def _content_texts(content):
    if isinstance(content, str):
        return [content]
    return [part.get("text", "") for part in _content_parts(content) if isinstance(part.get("text"), str)]


def _bytes(path):
    try:
        return os.stat(path, follow_symlinks=False).st_size
    except OSError:
        return None


def _sorted_counts(counts):
    return {key: counts[key] for key in sorted(counts)}


# --- discovery ---------------------------------------------------------------------------
def default_roots():
    home = os.path.expanduser("~")
    return {
        "pi": os.environ.get("PI_CODING_AGENT_DIR", "").strip() or os.path.join(home, ".pi", "agent", "sessions"),
        "codex-ark": os.path.join(os.environ.get("CODEX_ARK_HOME", "").strip() or os.path.join(home, ".codex-ark"), "sessions"),
        "trae": os.path.join(home, ".trae", "cli", "sessions"),
    }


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
        if not root or not os.path.isdir(root):
            discovered.append({"agent": agent, "root": root, "status": "root_missing", "files": 0})
            continue
        files = []
        if agent == "pi":
            files = _pi_candidates(root, worktree)
        else:
            files = _rollout_candidates(root, worktree)
        discovered.append({"agent": agent, "root": root, "status": "ok", "files": len(files)})
        found.extend((agent, path) for path in files)
    return found, discovered


def _pi_candidates(root, worktree):
    wanted = {pi_slug(worktree)}
    inside_prefix = pi_slug(worktree)[:-2]  # sessions started in a subdirectory of the worktree
    paths = []
    try:
        entries = sorted(os.scandir(root), key=lambda entry: entry.name)
    except OSError:
        return []
    for entry in entries:
        if not entry.is_dir(follow_symlinks=False):
            continue
        if entry.name not in wanted and not entry.name.startswith(inside_prefix + "-"):
            continue
        try:
            inner = sorted(os.scandir(entry.path), key=lambda item: item.name)
        except OSError:
            continue
        paths.extend(item.path for item in inner
                     if item.is_file(follow_symlinks=False) and item.name.endswith(".jsonl"))
    return paths


def _rollout_candidates(root, worktree):
    paths = []
    for day in _walk_dirs(root, depth=3):
        try:
            entries = sorted(os.scandir(day), key=lambda entry: entry.name)
        except OSError:
            continue
        for entry in entries:
            if not entry.is_file(follow_symlinks=False) or not entry.name.endswith(".jsonl"):
                continue
            if not entry.name.startswith("rollout-"):
                continue
            meta = _first_payload(entry.path)
            if _workspace_matches(meta, worktree):
                paths.append(entry.path)
    return paths


def _walk_dirs(root, depth):
    """Yield directories up to `depth` levels below `root` (day partitions, nothing deeper)."""
    level = [root]
    for _ in range(depth):
        next_level = []
        for base in level:
            try:
                with os.scandir(base) as entries:
                    for entry in entries:
                        if entry.is_dir(follow_symlinks=False):
                            next_level.append(entry.path)
            except OSError:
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
def intent_matches(session, issue):
    """Does the user-side text of this session name the issue it is supposed to belong to?"""
    if not issue:
        return None
    text = session.get("user_text") or ""
    if not text:
        return None
    number = str(issue).lstrip("#")
    patterns = (f"#{number}", f"issues/{number}", f"issue {number}", f"issue-{number}")
    return any(pattern in text for pattern in patterns)


# --- anomalies ---------------------------------------------------------------------------
def anomaly_pointers(sessions, thresholds=None):
    """Emit evidence pointers for the slices a reviewer should read, never a conclusion."""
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
    return sorted(pointers, key=lambda item: (item["agent"], item["path"], item["line_start"],
                                              item["trigger_rule"]))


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
        # pi states no exit code, so `ok` is None there; a failure is left to repeated_failing_test.
        if first is None or first.get("ok") is False or call.get("ok") is False:
            continue
        if call.get("kind") == "test" and first.get("kind") != "test":
            continue
        wall = _seconds(call.get("timestamp"), first.get("timestamp"))
        outcome = "ok" if first.get("ok") is True and call.get("ok") is True else "unknown"
        repeats.append({"kind": call.get("kind"), "line": call.get("line") or 1,
                        "command": key[:120], "wall_seconds": wall if wall is not None else 0.0,
                        "outcome": outcome})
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


# --- assembly ----------------------------------------------------------------------------
def build_facts(worktree, issue=None, roots=None, agents=AGENTS, thresholds=None, strict_intent=True):
    roots = roots or default_roots()
    candidates, discovered = discover(roots, worktree, agents)
    sessions, gaps = [], []
    seen = set()
    for agent, path in candidates:
        key = (agent, os.path.realpath(path))
        if key in seen:
            continue
        seen.add(key)
        try:
            if agent == "pi":
                session = parse_pi(path, issue=issue)
            else:
                session = parse_codex_rollout(path, agent, issue=issue)
        except (OSError, ValueError) as error:
            gaps.append({"kind": "unreadable_transcript", "agent": agent, "path": path, "error": str(error)})
            continue
        sessions.append(session)
    included, excluded = [], []
    for session in sessions:
        matched = intent_matches(session, issue)
        session["intent_match"] = matched
        if strict_intent and issue and matched is False:
            excluded.append({"agent": session["agent"], "path": session["path"],
                             "session_id": session.get("session_id"),
                             "reason": "intent_mismatch"})
            continue
        included.append(session)
    for session in included:
        for gap in session.get("gaps") or []:
            gaps.append({"agent": session["agent"], "path": session["path"], **gap})
    tokens = _token_groups(included)
    blind = _blind_rules(included)
    verdict = _verdict(included, gaps, excluded)
    return {
        "schema_version": SCHEMA_VERSION,
        "issue": issue,
        "worktree": os.path.abspath(worktree),
        "completeness": {
            "verdict": verdict,
            "gaps": sorted(gaps, key=lambda item: (item.get("agent") or "", item.get("kind") or "",
                                                   item.get("line") or 0)),
            "excluded_sessions": sorted(excluded, key=lambda item: (item["agent"], item["path"])),
            "discovered": discovered,
            "blind_rules": blind,
            "sessions": [{"agent": s["agent"], "session_id": s.get("session_id"),
                          "thread_source": s.get("thread_source"), "path": s["path"],
                          "sha256": s.get("sha256"), "bytes": s.get("bytes"),
                          "intent_match": s.get("intent_match")} for s in included],
        },
        "summary_metrics": _summary(included),
        "token_usage_groups": tokens,
        "sessions": [_public_session(session) for session in included],
        "anomaly_pointers": anomaly_pointers(included, thresholds),
    }


def _finish(session, issue=None):
    session["exit_code_coverage"] = session.get("exit_code_coverage") or {"results": 0,
                                                                          "with_verdict": 0}
    turns = session.get("turns")
    if turns is None:
        turns = []
    session["turns"] = turns
    session.setdefault("tool_calls", [])
    session.setdefault("tool_calls_by_kind", {})
    session.setdefault("usage", {"known": False, "counter_semantics": "absent",
                                 "total_tokens": None, "input": None, "cached_input": None,
                                 "output": None, "reasoning": None, "cost_known": None})
    session.setdefault("first_edit_call", None)
    session.setdefault("calls_before_first_edit", None)
    session.setdefault("user_text", "")
    session.setdefault("last_at", None)
    session.setdefault("first_at", None)
    session.setdefault("intent_match", intent_matches(session, issue) if issue else None)
    return session


FIELDS = ("total_tokens", "input", "cached_input", "output", "reasoning")


FAILURE_RULES = ("consecutive_tool_error", "repeated_failing_test")


def _blind_rules(sessions):
    """Rules that cannot fire because the session states no tool verdict at all.

    A blank error section is ambiguous between "nothing failed" and "nothing was readable"; this is
    what tells them apart, without pretending the session is defective."""
    blind = []
    for session in sessions:
        coverage = session.get("exit_code_coverage") or {}
        if coverage.get("results") and not coverage.get("with_verdict"):
            blind.append({"agent": session["agent"], "session_id": session.get("session_id"),
                          "rules": list(FAILURE_RULES), "results": coverage["results"],
                          "reason": "tool results state no exit code"})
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
                                        "known": False, "sessions": 0, "cost_known": usage.get("cost_known"),
                                        "sums": {field: 0 for field in FIELDS},
                                        "unknown": {field: True for field in FIELDS},
                                        "cost_unknown": True})
        group["sessions"] += 1
        if usage.get("known"):
            group["known"] = True
            for field in FIELDS:
                value = usage.get(field)
                if value is None:
                    group["unknown"][field] = True
                else:
                    group["unknown"][field] = False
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
        return "partial" if excluded else "unavailable"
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
    }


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
        "intent_match": session.get("intent_match"),
        "turns": session.get("turns") or [],
        "tool_calls_by_kind": session.get("tool_calls_by_kind") or {},
        "first_edit_call": session.get("first_edit_call"),
        "calls_before_first_edit": session.get("calls_before_first_edit"),
        "usage": session.get("usage") or {},
        "exit_code_coverage": session.get("exit_code_coverage") or {},
        "gaps": session.get("gaps") or [],
    }


# --- CLI ---------------------------------------------------------------------------------
def main(argv=None):
    parser = argparse.ArgumentParser(description="Extract deterministic facts from finished sessions.")
    parser.add_argument("--worktree", required=True, help="worktree the issue was implemented in")
    parser.add_argument("--issue", default=None, help="issue reference, e.g. 89 or acme/repo#89")
    parser.add_argument("--root", action="append", default=[], metavar="AGENT=PATH",
                        help="override a store root (repeatable)")
    parser.add_argument("--agents", default=",".join(AGENTS))
    parser.add_argument("--out", default=None)
    parser.add_argument("--explain", action="store_true")
    args = parser.parse_args(argv)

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

    facts = build_facts(args.worktree, issue=args.issue, roots=roots, agents=agents)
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
