"""Normalize native transcripts from Pi, Codex rollouts, Antigravity and Devin.

A parser's only job is to turn bytes into the normalised session shape; it never judges. Anything a
parser cannot see is reported as a gap or a capability limit, never as a zero.
"""

from __future__ import annotations

import ast
import hashlib
import json
import os
import re
import sqlite3
from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path

from session_records import (_as_dict, _bytes, _content_parts, _content_texts, _exit_code, _iso,
                            _json_arg, _read_lines, _seconds, _sorted_counts,
                            entry_text_from_texts, file_sha256, output_markers)
from session_taxonomy import (SHELL_TOOLS, annotate_call, classify_tool, _command_key,
                              _custom_call_args, _custom_call_commands,
                              _custom_call_escalations, _custom_call_kinds)

from trae_turn_error import gateway_failure

#: Explicit provider retry/rate-limit event markers accepted from native
#: records. Only structured fields are read — message prose is never parsed and
#: a lone error timestamp is never turned into a guessed wait interval.
PROVIDER_RETRY_MARKERS = frozenset({
    "provider_retry_wait", "rate_limit", "rate_limit_exceeded",
    "too_many_requests", "retry", "backoff", "server_overloaded", "overloaded",
})


def _provider_retry_marker(source):
    for key in ("retry_reason", "retryReason", "reason", "type", "event",
                "customType"):
        value = source.get(key)
        if isinstance(value, str):
            name = value.strip().lower().replace("-", "_").replace(" ", "_")
            if name in PROVIDER_RETRY_MARKERS:
                return name
    return None


def _retry_wait_event(*sources, line, default_timestamp=None):
    """Extract one explicit provider retry wait interval, or None.

    Requires a recorded retry signal (HTTP 429 status, a retry/rate-limit/
    backoff marker or reason, or a positive retry delay) plus both interval
    endpoints: ``started_at`` + ``ended_at`` or a timestamp plus
    ``retry_after_ms`` / ``retry_after`` seconds. Signals and interval fields
    may live on different layers of the same record (outer ``customType`` with
    inner ``data`` timestamps). Anything missing stays None.
    """
    candidates = [source for source in sources if isinstance(source, dict)]

    def first_present(keys):
        for source in candidates:
            for key in keys:
                value = source.get(key)
                if value is not None:
                    return value
        return None

    def status_of(source):
        for key in ("status_code", "statusCode", "http_status", "httpStatus"):
            raw = source.get(key)
            if isinstance(raw, str):
                try:
                    raw = int(raw.strip())
                except ValueError:
                    continue
            if isinstance(raw, int) and not isinstance(raw, bool):
                return raw
        return None

    def delay_ms(source):
        for keys, factor in ((("retry_after_ms", "retryAfterMs"), 1),
                             (("retry_after", "retryAfter"), 1000)):
            for key in keys:
                raw = source.get(key)
                if (isinstance(raw, (int, float)) and not isinstance(raw, bool)
                        and raw > 0):
                    return raw * factor
        return None

    def has_signal(source):
        return (status_of(source) == 429
                or _provider_retry_marker(source) is not None
                or delay_ms(source) is not None)

    statuses = [status_of(source) for source in candidates]
    statuses = [status for status in statuses if status is not None]
    status = 429 if 429 in statuses else (statuses[0] if statuses else None)
    marker = None
    for source in candidates:
        marker = _provider_retry_marker(source)
        if marker is not None:
            break
    retry_ms = None
    for source in candidates:
        retry_ms = delay_ms(source)
        if retry_ms is not None:
            break
    if status != 429 and marker is None and retry_ms is None:
        return None
    start_raw = first_present(("started_at", "startedAt"))
    if start_raw is None:
        # Prefer the timestamp on the layer carrying the retry evidence over an
        # unrelated envelope timestamp.
        start_raw = next((source.get("timestamp") for source in candidates
                          if has_signal(source) and source.get("timestamp") is not None),
                         None)
    if start_raw is None:
        start_raw = first_present(("timestamp",))
    if start_raw is None:
        start_raw = default_timestamp
    end_raw = first_present(("ended_at", "endedAt", "resumed_at", "resumedAt"))
    start = _iso(start_raw)
    end = _iso(end_raw)
    if start is not None and end is None and retry_ms is not None:
        try:
            moment = datetime.fromisoformat(start.replace("Z", "+00:00"))
            end = (moment + timedelta(milliseconds=retry_ms)
                   ).isoformat().replace("+00:00", "Z")
        except (ValueError, OverflowError):
            end = None
    if start is None or end is None:
        return None
    elapsed = _seconds(end, start)
    if elapsed is None or elapsed <= 0:
        return None
    reason = marker or ("rate_limit" if status == 429 else "backoff")
    if reason == "provider_retry_wait":
        reason = "retry"
    return {
        "line": line,
        "started_at": start,
        "ended_at": end,
        "reason": reason,
        "status_code": status,
        "retry_after_ms": int(retry_ms) if retry_ms is not None else None,
    }


KNOWN_PI_RECORDS = frozenset({"session", "model_change", "thinking_level_change", "custom",
                              "message", "session_info"})
KNOWN_ROLLOUT_RECORDS = frozenset({"session_meta", "event_msg", "response_item", "world_state",
                                   "turn_context", "token_usage_record", "compacted",
                                   "inter_agent_communication_metadata",
                                   "trae_retained_context_checkpoint"})
KNOWN_RESPONSE_ITEMS = frozenset({"message", "function_call", "function_call_output",
                                  "custom_tool_call", "custom_tool_call_output", "agent_message",
                                  "reasoning", "trae_extra_info", "additional_tools"})
KNOWN_EVENT_MESSAGES = frozenset({"item_completed", "token_count", "thread_settings_applied",
                                  "task_started", "task_complete", "turn_aborted"})
# Antigravity writes a step stream, not an event stream: a user request, then planner steps.
KNOWN_AGY_RECORDS = frozenset({"USER_INPUT", "PLANNER_RESPONSE", "GENERIC", "SYSTEM_MESSAGE"})
# CodeBuddy writes one JSON object per record with top-level `cwd`/`sessionId`/`timestamp`.
KNOWN_CODEBUDDY_RECORDS = frozenset({"message", "function_call", "function_call_result", "reasoning",
                                     "credit-usage", "turn-metrics", "session-meta",
                                     "file-history-snapshot", "summary", "ai-title",
                                     "model-usage", "ptc-execution"})

AGENTS = ("trae", "pi", "codex", "codex-ark", "agy", "codebuddy")
CONTRACTS = {
    "trae": "trae-jsonl-rollout-v1",
    "pi": "pi-transcript-v3",
    # `codex` and `codex-ark` share the rollout envelope; the agent name, not the contract,
    # says which store wrote it.
    "codex": "codex-jsonl-v1",
    "codex-ark": "codex-jsonl-v1",
    "agy": "antigravity-transcript-v1",
    "codebuddy": "codebuddy-jsonl-v1",
}

# What one entry of `turns` means per adapter. Same task, same work: `pi` opens a turn per user
# message (a continuation counts), while `trae` opens one per `task_started`/`task_complete` pair,
# so a single `trae` turn can span an entire delivery. A turn count or `max_turn_seconds` is only
# comparable inside one adapter; `summary_metrics.turn_semantics_by_agent` says which boundary was
# counted instead of letting one number describe both.
TURN_SEMANTICS = {
    "pi": "per_user_message",
    "trae": "per_task_started",
    "codex": "per_task_started",
    "codex-ark": "per_task_started",
    # USER_INPUT opens the turn; the planner steps that follow extend it rather than adding turns.
    "agy": "per_user_request",
    # A `role == "user"` message opens the turn; assistant messages and turn-metrics extend it.
    "codebuddy": "per_user_message",
}

# Locally reproduced: zsh:1: no matches found and (eval):1: no matches found.
# nomatch: no match is issue-requested compatibility, not locally reproduced; it
# must have the same shell diagnostic prefix, never match arbitrary quoted prose.
GLOB_DIAGNOSTIC = re.compile(
    r"^(?:zsh|\(eval\)):(?:\d+:)?[ \t]+"
    r"(?P<marker>no matches found|nomatch: no match):[ \t]+\S[^\n]*$", re.MULTILINE)

# A dispatched Worker's brief is not in its user text: the launch preamble names only the expected
# task and dispatch ids, and the body arrives through `orca orchestration check`. That output is the
# only place an intent reference exists for such a session, so it is kept - bounded, and with the
# truncation recorded, because a brief we only half read must not read as "this issue is absent".
# A check that names a target (`--run`, `--terminal`) reads someone *else's* inbox - the shape a
# coordinator polling workers writes - so it is not this session's task statement.
DISPATCH_CHECK = re.compile(r"\borchestration\s+check\b")
DISPATCH_ADDRESSED = re.compile(r"--(?:run|terminal|dispatch|handle|to)[\s=]|run-use")
DISPATCH_TEXT_LIMIT = 200_000


def _dispatch_check(command):
    if not isinstance(command, str) or not DISPATCH_CHECK.search(command):
        return False
    return not DISPATCH_ADDRESSED.search(command)


def _keep_dispatch_text(session, line, text):
    """Keep one `orchestration check` output as intent evidence, never more than the budget."""
    if not isinstance(text, str):
        # Unreadable output is a brief we could not read, not a session that names no issue.
        session["dispatch_text_truncated"] = True
        return
    kept = session.setdefault("dispatch_text", [])
    budget = DISPATCH_TEXT_LIMIT - sum(len(entry["text"]) for entry in kept)
    if budget <= 0:
        session["dispatch_text_truncated"] = True
        return
    body = text[:budget]
    if len(body) < len(text):
        session["dispatch_text_truncated"] = True
    kept.append({"line": line, "text": body})


#: An explicitly truncated result cannot prove two reads saw the same content.
TRUNCATED_OUTPUT = re.compile(r"(?i)\btruncated output\b")
#: The codex exec wrapper heads every result with a status line and a volatile
#: `Wall time N seconds`; the real output sits after an `Output:` line. A running
#: script reports `Script running with cell ID ...` and no exit verdict.
SCRIPT_HEADER = re.compile(r"^Script (completed|running)\b", re.IGNORECASE)
WRAPPER_HEAD = re.compile(
    r"^\s*(?:Script (?:completed|running)\b.*|Wall time\b.*|Chunk ID\b.*)\s*$",
    re.IGNORECASE)


WALL_SECONDS = re.compile(r"^Wall time\s+([0-9]+(?:\.[0-9]+)?)\s*seconds?\b",
                          re.IGNORECASE)


def _unwrap_exec_part(text):
    """Peel rollout exec envelopes → ``(content, statuses, failed, wall_seconds)``.

    Envelopes nest: a ``Script <state>`` head can carry a JSON chunk after
    ``Output:``, and a chunk's ``output`` can itself be wrapped again. Peel until
    plain content remains (bounded), collecting every status and wall-clock
    reading seen and failing on any inner non-zero ``exit_code``. Wall seconds
    are the tool's own measured duration (chunk ``wall_time_seconds`` or the
    ``Wall time N seconds`` head line), kept separately from call latency.
    Plain text is returned untouched with no wall reading."""
    statuses = []
    walls = []
    failed = False
    current = text
    for _ in range(4):
        nxt = None
        stripped = current.strip()
        if stripped.startswith("{"):
            try:
                obj = json.loads(stripped)
            except ValueError:
                obj = None
            if (isinstance(obj, dict) and isinstance(obj.get("output"), str)
                    and ("chunk_id" in obj or "wall_time_seconds" in obj)):
                code = obj.get("exit_code")
                if isinstance(code, int) and code != 0:
                    failed = True
                # A chunk without `exit_code` is a still-running snapshot.
                statuses.append("running" if "exit_code" not in obj else "completed")
                wall = obj.get("wall_time_seconds")
                if isinstance(wall, (int, float)) and not isinstance(wall, bool):
                    walls.append(float(wall))
                nxt = obj["output"]
        if nxt is None:
            lines = current.split("\n")
            head = lines[0].strip() if lines else ""
            wall_match = WALL_SECONDS.match(head)
            if SCRIPT_HEADER.match(head) or wall_match:
                if SCRIPT_HEADER.match(head):
                    statuses.append("running" if "running" in head.lower()
                                    else "completed")
                # The Wall time line may follow the Script head, not lead it:
                # scan the wrapper head lines up to the Output: marker.
                idx = next((i for i, line in enumerate(lines)
                            if line.strip() == "Output:"), None)
                head_end = idx if idx is not None else min(len(lines), 4)
                for line in lines[:head_end]:
                    wm = WALL_SECONDS.match(line.strip())
                    if wm:
                        walls.append(float(wm.group(1)))
                        break
                if idx is not None:
                    nxt = "\n".join(lines[idx + 1:])
                elif SCRIPT_HEADER.match(head):
                    # Header without the Output: marker: drop only wrapper head lines.
                    cut = 0
                    while cut < len(lines) and WRAPPER_HEAD.match(lines[cut]):
                        cut += 1
                    nxt = "\n".join(lines[cut:])
        if nxt is None or nxt == current:
            break
        current = nxt
    return current, statuses, failed, walls


def _output_facts(texts, output, *, failed=False, envelope=False):
    """Content facts of one paired result → ``{digest, bytes, truncated, wall_ms}``.

    Only computed for a call with an attributable result record. ``digest``
    stays ``None`` — unknown, never a guess — when the output is empty, the
    call or an inner envelope reports failure, the source says it truncated
    the output, or nothing attributable remains. ``bytes`` (UTF-8 length of
    the *unwrapped* output text, envelope JSON/chunk metadata excluded).
    ``wall_ms`` is the *first* envelope's own reported duration in record
    order — the outer report — and ``inner_wall_ms`` the largest later or
    deeper reading. A multi-part result (a ``Script`` head followed by
    several independent JSON chunks) contributes its head's wall once as the
    outer figure; every chunk wall after it is inner, so inner durations are
    never re-added to the outer total. The two measure different spans and
    are kept apart; neither is derived into a precise interval — they are
    durations anchored at the call, not start/end pairs. ``envelope`` unwraps
    the rollout exec wrapper recursively; plain transcript text is measured
    verbatim."""
    facts = {'digest': None, 'bytes': None, 'truncated': None, 'wall_ms': None,
             'inner_wall_ms': None, 'statuses': []}
    parts = ([part for part in texts if isinstance(part, str)]
             if isinstance(texts, list)
             else [output] if isinstance(output, str) else [])
    if not parts:
        return facts
    truncated = bool(TRUNCATED_OUTPUT.search("\n".join(parts)))
    facts['truncated'] = truncated
    bodies, statuses, walls = [], set(), []
    inner_failed = False
    for part in parts:
        if envelope:
            content, part_statuses, part_failed, part_walls = _unwrap_exec_part(part)
            bodies.append(content)
            statuses.update(part_statuses)
            walls.extend(part_walls)
            inner_failed = inner_failed or part_failed
        else:
            bodies.append(part)
    facts['statuses'] = sorted(statuses)
    body = "\n".join(bodies).strip("\n")
    facts['bytes'] = len(body.encode("utf-8", "replace"))
    if walls:
        # Peel order within a part is outer→inner and parts keep record
        # order, so walls[0] is the outermost report of the whole result.
        # Everything after it — deeper peels and later parts' chunks — is an
        # inner reading of the same output: reported, never summed into the
        # outer figure (nested envelopes can also re-report one span).
        facts['wall_ms'] = int(walls[0] * 1000)
        if len(walls) > 1:
            facts['inner_wall_ms'] = int(max(walls[1:]) * 1000)
    # Digest gating is unchanged and strict: no identity on failure,
    # truncation or empty attributable content.
    if failed or inner_failed or truncated or not body.strip():
        return facts
    material = body
    if statuses:
        material += "\n" + "\n".join(
            "[exec-status:%s]" % status for status in sorted(statuses))
    facts['digest'] = hashlib.sha256(
        material.encode("utf-8", "replace")).hexdigest()
    return facts


def _output_digest(texts, output, *, failed=False, envelope=False):
    """Backward-compatible digest view of :func:`_output_facts`."""
    return _output_facts(texts, output, failed=failed,
                         envelope=envelope)['digest']


def _call_outcome(call, statuses):
    """ok / failed / running / unknown from the recorded verdict and envelope status."""
    if call.get("ok") is False:
        return "failed"
    code = call.get("exit_code")
    if isinstance(code, int) and code != 0:
        return "failed"
    if call.get("ok") is True or code == 0:
        return "ok"
    if "running" in (statuses or ()):
        return "running"
    # A completed exec envelope with no failure verdict is a finished call;
    # "completed" is the tool's own status word, not an invented success.
    if "completed" in (statuses or ()):
        return "ok"
    return "unknown"


def _call_failed(call):
    """A positively failed call: tool-reported error or a non-zero exit verdict."""
    if call.get("ok") is False:
        return True
    code = call.get("exit_code")
    return isinstance(code, int) and code != 0


def _glob_rejection(text, line, call, timestamp, next_record):
    """Positive output evidence only; no marker is unknown, not proof a check ran.

    ``text`` may be one string or the output's text parts; parts are joined with a
    newline so a diagnostic that starts a later part is still at a line start."""
    if (call.get("name") or "").strip().lower() not in SHELL_TOOLS:
        return None
    if isinstance(text, list):
        text = "\n".join(part for part in text if isinstance(part, str))
    if isinstance(text, str) and (match := GLOB_DIAGNOSTIC.search(text)):
        next_line, following = next_record if next_record else (None, {})
        # Do not skip a malformed/missing-timestamp record to manufacture a duration.
        return {"marker": match.group("marker"), "line": line,
                "timestamp": _iso(timestamp), "next_line": next_line,
                "next_timestamp": (_iso(following.get("timestamp"))
                                   if next_line == line + 1 else None)}
    return None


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
    entry_text = ""
    first_edit = None
    current_turn = None
    last_at = None
    retries = []
    unknown_records = {}
    results = verdicts = 0
    for record_position, (index, record) in enumerate(records):
        kind = record.get("type")
        if record.get("parentId") and record["parentId"] not in known_ids:
            session["gaps"].append({"kind": "broken_parent_link", "line": index,
                                    "id": record.get("id")})
        if record.get("timestamp"):
            last_at = _iso(record["timestamp"])
        retry_event = _retry_wait_event(
            record, record.get("data"), record.get("message"), line=index,
            default_timestamp=record.get("timestamp"))
        if retry_event is not None:
            retries.append(retry_event)
        if kind not in KNOWN_PI_RECORDS:
            if retry_event is None:
                unknown_records[kind or "<missing>"] = \
                    unknown_records.get(kind or "<missing>", 0) + 1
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
            texts = _content_texts(message.get("content"))
            user_text.extend(texts)
            if not entry_text:
                entry_text = entry_text_from_texts(texts)
        elif role == "assistant" and current_turn is not None:
            current_turn["ended_at"] = _iso(record.get("timestamp"))
        if role == "toolResult":
            results += 1
            call = _as_dict(message.get("toolResult"))
            texts = _content_texts(message.get("content"))
            output = " ".join(texts)
            code = _exit_code(output)
            verdicts += code is not None
            if call.get("toolCallId") or message.get("toolCallId"):
                for entry in reversed(calls):
                    if entry["call_id"] == (call.get("toolCallId") or message.get("toolCallId")):
                        entry["exit_code"] = code
                        entry["ok"] = None if code is None else code == 0
                        # pi's toolResult carries an explicit isError verdict
                        # (on the message or its toolResult block): honor it
                        # when no exit code was printed.
                        is_error = (call.get("isError") if "isError" in call
                                    else message.get("isError"))
                        if is_error:
                            entry["ok"] = False
                        elif entry["ok"] is None and is_error is not None:
                            entry["ok"] = True
                        # When the result record was found, its timestamp is what makes a per-call
                        # duration measurable at all; without it the slicer must time the slice.
                        entry["result_line"] = index
                        entry["result_at"] = _iso(record.get("timestamp"))
                        entry["output_markers"] = output_markers(texts, index, entry["ok"])
                        facts = _output_facts(
                            texts, output,
                            failed=(_call_failed(entry)
                                    or bool(call.get("isError"))
                                    or bool(message.get("isError"))))
                        entry["output_digest"] = facts["digest"]
                        entry["recorded_output_bytes"] = facts["bytes"]
                        entry["output_truncated"] = facts["truncated"]
                        entry["tool_wall_ms"] = facts["wall_ms"]
                        entry["inner_tool_wall_ms"] = facts["inner_wall_ms"]
                        entry["outcome"] = _call_outcome(entry, facts["statuses"])
                        if _dispatch_check(entry.get("command")):
                            _keep_dispatch_text(session, index, output)
                        if rejection := _glob_rejection(
                                texts, index, entry, record.get("timestamp"),
                                records[record_position + 1] if record_position + 1 < len(records) else None):
                            entry.setdefault("zsh_glob_rejection", rejection)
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
            calls.append(annotate_call({"line": index, "index": len(calls) + 1, "kind": canonical,
                                        "name": part.get("name"), "call_id": part.get("id"),
                                        "command": _command_key(argument.get("command")
                                                                or argument.get("cmd")),
                                        "timestamp": _iso(record.get("timestamp")),
                                        "exit_code": None, "ok": None}, argument))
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
        "entry_text": entry_text,
        "last_at": last_at,
        "provider_retry_waits": retries,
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
    entry_text = ""
    first_edit = None
    current_turn = None
    last_at = None
    usage_snapshot = None
    usage_per_response = 0
    usage_seen = False
    retries = []
    unknown_records = {}
    results = verdicts = 0
    for record_position, (index, record) in enumerate(records):
        payload = _as_dict(record.get("payload"))
        stream = (record.get("type"), payload.get("type"))
        retry_event = _retry_wait_event(
            record, payload, line=index,
            default_timestamp=record.get("timestamp"))
        if retry_event is not None:
            if record.get("timestamp"):
                last_at = _iso(record["timestamp"])
            retries.append(retry_event)
        known = (stream[0] in KNOWN_ROLLOUT_RECORDS and
                 (stream[0] != "response_item" or stream[1] in KNOWN_RESPONSE_ITEMS) and
                 (stream[0] != "event_msg" or stream[1] in KNOWN_EVENT_MESSAGES))
        if not known:
            if retry_event is None:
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
                if agent == "trae" and (code := gateway_failure(payload.get("error"))) is not None:
                    current_turn["error_code"] = code
                    session["gaps"].append({"kind": "turn_gateway_error", "line": index,
                                            "error_code": code})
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
            inner_escalations = _custom_call_escalations(payload.get("input"))
            inner_args = _custom_call_args(payload.get("input"))
            # A script that runs several tools produces ONE output record for all of them:
            # it cannot be attributed to any single inner call. The script call itself keeps
            # the call_id so the shared result is measured once on the outer call
            # (measurement_scope='script'); each inner action stays unpaired with scope
            # 'inner' — totals neither double-count nor drop the output.
            shared = len(inner_calls) > 1
            script_id = payload.get("call_id") or payload.get("id")
            if shared and script_id:
                wrapper_kind = classify_tool(payload.get("name"), {})
                tools[wrapper_kind] = tools.get(wrapper_kind, 0) + 1
                calls.append(annotate_call({
                    "line": index, "index": len(calls) + 1, "kind": wrapper_kind,
                    "name": payload.get("name") or "script",
                    "call_id": script_id,
                    "command": None,
                    "timestamp": _iso(record.get("timestamp")),
                    "exit_code": None, "ok": None,
                    "shared_output": False,
                    "measurement_scope": "script"}, {}))
            for position, (inner_name, canonical) in enumerate(inner_calls):
                tools[canonical] = tools.get(canonical, 0) + 1
                calls.append(annotate_call({
                    "line": index, "index": len(calls) + 1, "kind": canonical,
                    "name": inner_name,
                    "call_id": ((payload.get("call_id") or payload.get("id"))
                                if position == 0 and not shared else None),
                    "parent_call_id": script_id if shared else None,
                    "command": inner_commands[position] if position < len(inner_commands) else None,
                    "timestamp": _iso(record.get("timestamp")),
                    "exit_code": None, "ok": None,
                    "shared_output": shared,
                    "measurement_scope": "inner" if shared else "call",
                    # Parsed inside this call's own argument span only — a
                    # sandbox_permissions flag on a sibling inner call in the
                    # same script never leaks across the boundary.
                    "requires_escalation": (inner_escalations[position]
                                            if position < len(inner_escalations)
                                            else False)},
                    inner_args[position] if position < len(inner_args) else None))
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
            calls.append(annotate_call(call, argument))
            if canonical == "edit" and first_edit is None:
                first_edit = len(calls)
        elif stream in (("response_item", "function_call_output"),
                        ("response_item", "custom_tool_call_output")):
            raw_output = payload.get("output")
            if isinstance(raw_output, list):
                texts = _content_texts(raw_output)
                output = " ".join(texts)
            else:
                texts, output = raw_output, raw_output
            results += 1
            code = _exit_code(output)
            verdicts += code is not None
            if calls and code is not None:
                for call in reversed(calls):
                    if call["call_id"] == (payload.get("call_id") or payload.get("id")):
                        call["exit_code"] = code
                        call["ok"] = code == 0
                        break
            # Add output evidence separately; leave historical verdict pairing above intact.
            if calls and (payload.get("call_id") or payload.get("id")):
                for call in reversed(calls):
                    if call["call_id"] == (payload.get("call_id") or payload.get("id")):
                        call["result_line"] = index
                        call["result_at"] = _iso(record.get("timestamp"))
                        call["output_markers"] = output_markers(texts, index, call.get("ok"))
                        facts = _output_facts(
                            texts, output, envelope=True, failed=_call_failed(call))
                        call["output_digest"] = facts["digest"]
                        call["recorded_output_bytes"] = facts["bytes"]
                        call["output_truncated"] = facts["truncated"]
                        call["tool_wall_ms"] = facts["wall_ms"]
                        call["inner_tool_wall_ms"] = facts["inner_wall_ms"]
                        call["outcome"] = _call_outcome(call, facts["statuses"])
                        if _dispatch_check(call.get("command")):
                            _keep_dispatch_text(session, index,
                                                " ".join(texts) if isinstance(texts, list) else output)
                        if rejection := _glob_rejection(
                                texts, index, call, record.get("timestamp"),
                                records[record_position + 1] if record_position + 1 < len(records) else None):
                            call.setdefault("zsh_glob_rejection", rejection)
                        break
        elif stream == ("response_item", "message") and payload.get("role") == "user":
            texts = _content_texts(payload.get("content"))
            user_text.extend(texts)
            if not entry_text:
                entry_text = entry_text_from_texts(texts)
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
        "entry_text": entry_text,
        "last_at": last_at,
        "provider_retry_waits": retries,
    })
    return _finish(session, issue=issue)

def _snapshot_total(snapshot):
    if not snapshot:
        return None
    return snapshot.get("total_tokens")

def _finish(session, issue=None):
    session["exit_code_coverage"] = session.get("exit_code_coverage") or {"results": 0,
                                                                          "with_verdict": 0}
    turns = session.get("turns")
    if turns is None:
        turns = []
    session["turns"] = turns
    session.setdefault("tool_calls", [])
    for call in session["tool_calls"]:
        call.setdefault("zsh_glob_rejection", None)
        # Annotated at parse time when the raw arguments were still in hand; an adapter that did not
        # annotate (or a call shape that carries none) states "no pattern" / "scope unknown" rather
        # than omitting the key, so a rule can tell "not read" from "nothing there".
        call.setdefault("search_terms", [])
        call.setdefault("test_scope", None)
        call.setdefault("read_target", None)
        call.setdefault("edit_paths", None)
        call.setdefault("result_line", None)
        call.setdefault("result_at", None)
        # `blind_rules` distinguishes unavailable output diagnostics from no marker matches.
        call.setdefault("output_markers", [])
        call.setdefault("output_digest", None)
        call.setdefault("shared_output", False)
        call.setdefault("poll_object", None)
        # Generic observation facts (P0-2): independent of command semantics.
        # Unpaired calls stay None/unknown — never a zero or a guess.
        call.setdefault("recorded_output_bytes", None)
        call.setdefault("output_truncated", None)
        call.setdefault("outcome", "unknown")
        call.setdefault("parent_call_id", None)
        call.setdefault("measurement_scope", "call")
        call.setdefault("tool_wall_ms", None)
        call.setdefault("inner_tool_wall_ms", None)
        call.setdefault("requires_escalation", False)
    session.setdefault("tool_calls_by_kind", {})
    session.setdefault("usage", {"known": False, "counter_semantics": "absent",
                                 "total_tokens": None, "input": None, "cached_input": None,
                                 "output": None, "reasoning": None, "cost_known": None})
    session.setdefault("first_edit_call", None)
    session.setdefault("calls_before_first_edit", None)
    session.setdefault("user_text", "")
    session.setdefault("entry_text", "")
    session.setdefault("dispatch_text", [])
    session.setdefault("dispatch_text_truncated", False)
    session.setdefault("last_at", None)
    session.setdefault("first_at", None)
    session.setdefault("provider_retry_waits", [])
    session.setdefault("intent_match", None)  # the orchestrator decides intent, after parsing
    return session


#: Devin's ATIF transcript names its shell tool ``exec`` and polls the same stream with
#: ``get_output``; the sessions.db fallback already reads both as shell. Kept in step with
#: ``DEVIN_DB_SHELL_TOOLS`` so the two Devin paths classify the same call the same way.
DEVIN_ATIF_SHELL_TOOLS = SHELL_TOOLS | frozenset({"exec", "get_output"})


def parse_devin(path):
    """ATIF-v1 JSON from the Devin CLI. Step times are observations, not tool intervals."""
    file = Path(path)
    raw = file.read_bytes()
    doc = _as_dict(json.loads(raw))
    version = doc.get("schema_version")
    steps = doc.get("steps")
    # The file name is not the session identity: agent_logs exports are named
    # by export, not by session, so discovery keys on this field instead.
    if (not isinstance(version, str) or not re.fullmatch(r"ATIF-v1(?:\.[0-9]+)+", version)
            or not isinstance(doc.get("session_id"), str)
            or not doc["session_id"].strip() or not isinstance(steps, list)):
        raise ValueError("devin_contract")

    calls, times, user_text, retries = [], [], [], []
    entry_text = ""
    results = defaultdict(list)
    for line, step in enumerate(_devin_objects(steps), 1):
        timestamp = _iso(step.get("timestamp"))
        if timestamp is not None:
            times.append(timestamp)
        retry_event = _retry_wait_event(
            step, line=line, default_timestamp=step.get("timestamp"))
        if retry_event is not None:
            retries.append(retry_event)
        if step.get("source") == "user":
            message = step.get("message")
            texts = _content_texts(message.get("content")
                                   if isinstance(message, dict) else message)
            user_text.extend(texts)
            if not entry_text:
                entry_text = entry_text_from_texts(texts)
        for call in _devin_objects(step.get("tool_calls")):
            name = call.get("function_name")
            if not isinstance(name, str) or not name.strip():
                raise ValueError("devin_contract")
            args = _json_arg(call.get("arguments"))
            calls.append(annotate_call({
                "line": line, "index": len(calls) + 1, "timestamp": timestamp,
                "name": name, "kind": classify_tool(name, args,
                                                     shell_tools=DEVIN_ATIF_SHELL_TOOLS),
                "call_id": _devin_id(call.get("tool_call_id")),
                "command": _command_key(args.get("command") or args.get("cmd")),
                "exit_code": None, "ok": None,
            }, args))
        observation = step.get("observation")
        if observation is not None and not isinstance(observation, dict):
            raise ValueError("devin_contract")
        observation = observation or {}
        for result in _devin_objects(observation.get("results")):
            results[_devin_id(result.get("source_call_id"))].append(
                (line, timestamp, result))

    call_counts = Counter(call["call_id"] for call in calls)
    paired = verdicts = 0
    for call in calls:
        call_id = call["call_id"]
        matches = results.get(call_id, ())
        if not call_id or call_counts[call_id] != 1 or len(matches) != 1:
            call["shared_output"] = bool(call_id and matches and call_counts[call_id] > 1)
            continue
        line, result_at, result = matches[0]
        call["shared_output"] = result.get("shared_output") is True
        if line < call["line"] or call["shared_output"]:
            continue
        _devin_result(call, line, result, result_at)
        paired += 1
        verdicts += call["exit_code"] is not None

    metrics = _as_dict(doc.get("final_metrics"))
    prompt, output = metrics.get("total_prompt_tokens"), metrics.get("total_completion_tokens")
    known = all(type(n) is int and n >= 0 for n in (prompt, output))
    result_count = sum(len(group) for group in results.values())
    gaps = ([{"kind": "tool_results_unverified"}]
            if paired != len(calls) or paired != result_count else [])
    return _finish({
        "agent": "devin", "session_id": doc["session_id"], "contract": version,
        "path": str(file), "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
        "first_at": times[0] if times else None, "last_at": times[-1] if times else None,
        "tool_calls": calls, "tool_calls_by_kind": _sorted_counts(
            Counter(call["kind"] for call in calls)),
        "user_text": " ".join(user_text),
        "entry_text": entry_text, "gaps": gaps,
        "exit_code_coverage": {"results": paired, "with_verdict": verdicts},
        "provider_retry_waits": retries,
        "usage": {"known": known, "counter_semantics": "session_total",
                  "total_tokens": prompt + output if known else None,
                  "input": prompt, "output": output},
    })


def _devin_objects(value):
    if value is None:
        return ()
    if not isinstance(value, list) or not all(isinstance(item, dict) for item in value):
        raise ValueError("devin_contract")
    return value


def _devin_id(value):
    return value if isinstance(value, str) and value.strip() else None


def _devin_result(call, line, result, result_at=None):
    texts = _content_texts(result.get("content"))
    code = result.get("exit_code")
    if type(code) is not int:
        code = (_exit_code("\n".join(texts))
                if call["name"].strip().lower() in DEVIN_ATIF_SHELL_TOOLS
                else None)
    recorded = result.get("outcome")
    ok = result.get("ok")
    if recorded == "failed" or result.get("is_error") is True:
        ok = False
    elif not isinstance(ok, bool):
        ok = True if recorded == "ok" or code == 0 else None
    # The observation step times the result record; it is the close of the call's interval,
    # not a tool-internal duration. Absent stays None rather than borrowing the call's time.
    call.update(exit_code=code, ok=False if code not in (None, 0) else ok, result_line=line,
                result_at=result_at)
    outcome = _call_outcome(call, [recorded])
    facts = _output_facts(texts, None, failed=outcome == "failed")
    truncated = True if result.get("output_truncated") is True else facts["truncated"]
    call.update(output_digest=None if truncated else facts["digest"],
                recorded_output_bytes=facts["bytes"], output_truncated=truncated,
                outcome=outcome)


# --- devin sessions.db fallback ---------------------------------------------------------
# Devin CLI prunes transcripts/ to a fixed cap of newest files (eviction by file
# mtime, chisel_agent::session_export::prune_transcripts), so sessions older than
# the cap only survive as sessions.db rows. message_nodes.chat_message carries the
# same roles the ATIF export renders; assistant tool_calls are stored as a
# Python-repr string and tool_call_state keeps the ACP ToolCall/update JSON pair.
DEVIN_DB_CONTRACT = "devin-sessions-db-v1"
# Devin CLI's shell tool is `exec`, and `get_output` polls the same shell stream, so
# only their results may carry an exit verdict: a `read` whose file contents happen
# to contain "Exit code: 1" is not a failed call.
DEVIN_DB_SHELL_TOOLS = SHELL_TOOLS | frozenset({"exec", "get_output"})


def _devin_node_id(value):
    """Node ids are INTEGER in the CLI's schema; older/fixture schemas declare TEXT."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and re.fullmatch(r"-?[0-9]+", value.strip()):
        return int(value.strip())
    return None


def _devin_db_calls(value):
    """Assistant ``tool_calls`` arrive as a Python-repr string, occasionally JSON."""
    if value is None:
        return ()
    if isinstance(value, str):
        try:
            value = ast.literal_eval(value)
        except (ValueError, SyntaxError, MemoryError, RecursionError):
            try:
                value = json.loads(value)
            except (ValueError, RecursionError):
                return ()
    if not isinstance(value, list):
        return ()
    return [item for item in value if isinstance(item, dict)]


def parse_devin_db(path, session_id):
    """Reconstruct a Devin session from sessions.db after its transcript was pruned.

    ``path`` may carry the session id after ``#`` so per-session DB fallbacks stay
    distinct under the discovery dedup key; ``session_id`` is authoritative.
    message_nodes is a forest of branches; ``sessions.main_chain_id`` names the
    active tip and its ancestor chain is the conversation the transcript renders.
    tool_call_state ids live in a different namespace than the message-level
    ``tool_call_id`` values, so results pair through the role=tool mirror only.
    """
    db_file = str(path).partition("#")[0]
    calls, times, user_text, gaps = [], [], [], []
    entry_text = ""
    results = defaultdict(list)
    digest = hashlib.sha256()
    # The digest is the session's identity, not just its message bytes: two sessions
    # with identical content must not collapse onto one evidence ref downstream.
    digest.update(b"devin-sessions-db-v1\0" + str(session_id).encode() + b"\0")
    source_bytes = 0
    try:
        with closing(sqlite3.connect(Path(db_file).as_uri() + "?mode=ro",
                                     uri=True)) as conn:
            # One read transaction = one consistent snapshot: a late UPDATE
            # landing between the tip lookup and the node scan can never mix
            # revisions inside a single parse (daily-discovery §3.1).
            conn.execute("BEGIN")
            tables = {row[0] for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'")}
            node_cols = {row[1] for row in conn.execute(
                'PRAGMA table_info(message_nodes)')}
            if not {'node_id', 'chat_message', 'session_id'} <= node_cols:
                raise ValueError("devin_contract")
            session_cols = ({row[1] for row in conn.execute(
                'PRAGMA table_info(sessions)')} if 'sessions' in tables else set())
            tip = (conn.execute("SELECT main_chain_id FROM sessions WHERE id = ?",
                                (session_id,)).fetchone()
                   if 'main_chain_id' in session_cols else None)
            parent = 'parent_node_id' if 'parent_node_id' in node_cols else 'NULL'
            created = 'created_at' if 'created_at' in node_cols else 'NULL'
            nodes = {}
            for node_id, parent_id, created_at, blob in conn.execute(
                    f'SELECT node_id, {parent}, {created}, chat_message'
                    ' FROM message_nodes WHERE session_id = ?', (session_id,)):
                key = _devin_node_id(node_id)
                if key is not None:
                    nodes[key] = (_devin_node_id(parent_id), created_at, blob)
    except sqlite3.Error:
        raise ValueError("devin_contract") from None
    if not nodes:
        raise ValueError("devin_contract")
    chain, cursor = [], _devin_node_id(tip[0]) if tip else None
    visited = set()
    while cursor is not None and cursor in nodes and cursor not in visited:
        visited.add(cursor)
        chain.append(cursor)
        cursor = nodes[cursor][0]
    if not chain:
        chain = sorted(nodes)
    for line, node_id in enumerate(sorted(chain), 1):
        parent, created_at, blob = nodes[node_id]
        if isinstance(blob, str):
            raw = blob.encode()
        else:
            raw = bytes(blob)
        digest.update(f"{node_id}\0{created_at}\0".encode())
        digest.update(raw)
        digest.update(b"\0")
        source_bytes += len(raw)
        timestamp = _iso(created_at)
        if timestamp is not None:
            times.append(timestamp)
        try:
            parsed = json.loads(blob)
        except (TypeError, ValueError, RecursionError):
            parsed = None
        if not isinstance(parsed, dict):
            gaps.append({"kind": "malformed_record", "line": line, "node_id": node_id})
            continue
        doc = parsed
        role = doc.get("role")
        if role == "user":
            content = doc.get("content")
            texts = _content_texts(content if isinstance(content, dict) else content)
            user_text.extend(texts)
            if not entry_text:
                entry_text = entry_text_from_texts(texts)
        elif role == "assistant":
            for item in _devin_db_calls(doc.get("tool_calls")):
                args = _json_arg(item.get("arguments"))
                name = item.get("name")
                calls.append(annotate_call({
                    "line": line, "index": len(calls) + 1, "timestamp": timestamp,
                    "name": name if isinstance(name, str) else "",
                    "kind": classify_tool(name, args) if isinstance(name, str) else "unknown",
                    "call_id": _devin_id(item.get("id") or item.get("tool_call_id")),
                    "command": _command_key(args.get("command") or args.get("cmd")),
                    "exit_code": None, "ok": None,
                }, args))
        elif role == "tool":
            call_id = _devin_id(doc.get("tool_call_id"))
            if call_id:
                content = doc.get("content")
                results[call_id].append((line, {
                    "content": content, "exit_code": None,
                    "outcome": None, "ok": None}))
    call_counts = Counter(call["call_id"] for call in calls)
    paired = verdicts = 0
    for call in calls:
        call_id = call["call_id"]
        matches = results.get(call_id, ())
        if not call_id or call_counts[call_id] != 1 or len(matches) != 1:
            call["shared_output"] = bool(call_id and matches and call_counts[call_id] > 1)
            continue
        line, result = matches[0]
        call["shared_output"] = result.get("shared_output") is True
        if line < call["line"] or call["shared_output"]:
            continue
        if call["name"].strip().lower() in DEVIN_DB_SHELL_TOOLS:
            result["exit_code"] = _exit_code("\n".join(_content_texts(result.get("content"))))
        _devin_result(call, line, result)
        paired += 1
        verdicts += call["exit_code"] is not None

    result_count = sum(len(group) for group in results.values())
    if paired != len(calls) or paired != result_count:
        gaps.append({"kind": "tool_results_unverified"})
    return _finish({
        "agent": "devin", "session_id": session_id, "contract": DEVIN_DB_CONTRACT,
        "path": db_file, "bytes": source_bytes, "sha256": digest.hexdigest(),
        "first_at": times[0] if times else None, "last_at": times[-1] if times else None,
        "tool_calls": calls, "tool_calls_by_kind": _sorted_counts(
            Counter(call["kind"] for call in calls)),
        "user_text": " ".join(user_text),
        "entry_text": entry_text, "gaps": gaps,
        "exit_code_coverage": {"results": paired, "with_verdict": verdicts},
        "usage": {"known": False, "counter_semantics": "session_total",
                  "total_tokens": None, "input": None, "output": None},
    })


# --- agy (Antigravity) -------------------------------------------------------------------
# The transcript gives no cwd or call IDs. Bind the workspace externally and pair only a planner
# with one call immediately followed by exactly one GENERIC step.
def parse_agy(path, workspace=None, issue=None):
    raw = _read_lines(path)
    session = {"agent": "agy", "contract": CONTRACTS["agy"], "path": path, "bytes": _bytes(path),
               "sha256": file_sha256(path), "gaps": []}
    records = []
    for index, line in enumerate(raw, 1):
        try:
            record = json.loads(line)
        except ValueError:
            record = None
        if not isinstance(record, dict):
            session["gaps"].append({"kind": "malformed_line", "line": index})
            record = None
        records.append((index, record))
    if not any(record is not None for _, record in records):
        session["gaps"].append({"kind": "empty_transcript"})
        return _finish(session)
    full = _agy_full_records(path, records, session)
    conversation = os.path.basename(os.path.dirname(os.path.dirname(os.path.dirname(path))))
    session.update({
        "session_id": conversation or None,
        "parent_thread_id": None,
        "thread_source": "user",
        "cwd": workspace,
        "workspace_roots": [workspace] if workspace else [],
        "first_at": _iso(next((r["created_at"] for _, r in records if r and r.get("created_at")), None)),
    })
    if not workspace:
        session["gaps"].append({"kind": "workspace_unbound",
                                "detail": "no cwd in the transcript; bind via history.jsonl"})
    turns, calls, tools = [], [], {}
    user_text = []
    entry_text = ""
    usage = {"input": 0, "cached_input": 0, "output": 0}
    usage_seen = False
    results = verdicts = 0
    first_edit = None
    current = None
    last_at = None
    retries = []
    pending_call = None
    for position, (index, record) in enumerate(records):
        previous_call, pending_call = pending_call, None
        if record is None:
            continue
        kind = record.get("type")
        retry_event = _retry_wait_event(
            record, full.get(index) or record, line=index,
            default_timestamp=record.get("created_at"))
        if retry_event is not None:
            if record.get("created_at"):
                last_at = _iso(record["created_at"])
            retries.append(retry_event)
        if kind not in KNOWN_AGY_RECORDS:
            if retry_event is None:
                session["gaps"].append({"kind": "unknown_record_type", "record_type": kind,
                                        "count": 1, "line": index})
            continue
        if record.get("created_at"):
            last_at = _iso(record["created_at"])
        full_record = full.get(index) or record
        if kind == "USER_INPUT":
            current = {"index": len(turns) + 1, "started_at": _iso(record.get("created_at")),
                       "ended_at": None, "duration_s": None, "ttft_s": None, "line": index}
            turns.append(current)
            texts = _agy_request_text(full_record.get("content"))
            user_text.extend(texts)
            if not entry_text:
                entry_text = entry_text_from_texts(texts)
        elif kind == "PLANNER_RESPONSE":
            if current is None:
                session["gaps"].append({"kind": "turn_without_start", "line": index})
                current = {"index": len(turns) + 1, "started_at": None, "ended_at": None,
                           "duration_s": None, "ttft_s": None, "line": index}
                turns.append(current)
            current["ended_at"] = _iso(record.get("created_at"))
            for key, source in (("input", "input_tokens"), ("output", "output_tokens"),
                                ("cached_input", "cache_read_tokens")):
                if record.get(source) is not None:
                    usage_seen = True
                    usage[key] += record[source]
            tool_calls = full_record.get("tool_calls") or []
            for call in tool_calls:
                if not isinstance(call, dict):
                    continue
                args = _agy_args(call.get("args"))
                canonical = classify_tool(call.get("name"), args)
                tools[canonical] = tools.get(canonical, 0) + 1
                calls.append(annotate_call({
                    "line": index, "index": len(calls) + 1, "kind": canonical,
                    "name": call.get("name"), "call_id": None,
                    "command": _command_key(args.get("command") or args.get("CommandLine")),
                    "timestamp": _iso(record.get("created_at")),
                    "exit_code": None, "ok": None}, args))
                if (len(tool_calls) == 1
                        and "tool_calls" not in (full_record.get("truncated_fields") or ())):
                    pending_call = calls[-1]
                if canonical == "edit" and first_edit is None:
                    first_edit = len(calls)
        elif kind == "GENERIC":
            results += 1
            # A malformed following line could be another result in this batch.
            following = records[position + 1][1] if position + 1 < len(records) else {}
            if (previous_call is not None and following is not None
                    and following.get("type") != "GENERIC"):
                _agy_pair_result(previous_call, index, record, full.get(index))
                verdicts += previous_call["exit_code"] is not None
    for turn in turns:
        turn["duration_s"] = _seconds(turn["ended_at"], turn["started_at"])
    session.update({
        "turns": turns, "tool_calls": calls, "tool_calls_by_kind": _sorted_counts(tools),
        "first_edit_call": first_edit,
        "calls_before_first_edit": (first_edit - 1) if first_edit else None,
        "exit_code_coverage": {"results": results, "with_verdict": verdicts},
        "usage": {"known": usage_seen, "counter_semantics": "unverified",
                  "total_tokens": (usage["input"] + usage["output"] + usage["cached_input"])
                  if usage_seen else None,
                  "input": usage["input"] if usage_seen else None,
                  "cached_input": usage["cached_input"] if usage_seen else None,
                  "output": usage["output"] if usage_seen else None,
                  "reasoning": None, "cost_known": None},
        "user_text": " ".join(user_text),
        "entry_text": entry_text,
        "last_at": last_at,
        "provider_retry_waits": retries,
    })
    return _finish(session)


def _agy_pair_result(call, index, compact, full):
    result = {**compact, **full} if full is not None else compact
    code = result.get("exit_code")
    code = code if type(code) is int else None
    status = result.get("status")
    failed = (status in ("ERROR", "FAILED", "ABORTED", "CANCELLED", "CANCELED")
              or code not in (None, 0))
    running = status in ("PENDING", "RUNNING")
    ok = None
    if failed:
        ok = False
    elif not running and (status == "DONE" or code == 0):
        ok = True
    content = result.get("content")
    full_content = full is not None and isinstance(full.get("content"), str)
    source = full if full_content else compact
    truncated = "content" in (source.get("truncated_fields") or ())
    facts = _output_facts(None, content, failed=failed or running or truncated or not full_content)
    call.update({
        "exit_code": code,
        "ok": ok,
        "outcome": _call_outcome({"ok": ok}, ("running",) if running else ()),
        "result_line": index,
        "result_at": _iso(result.get("created_at")),
        "output_digest": facts["digest"],
        "recorded_output_bytes": facts["bytes"],
        "output_truncated": True if truncated else facts["truncated"],
    })


def _agy_full_records(path, records, session):
    """Read aligned full rows for tool output and fields explicitly cut from the compact file."""
    truncated = [index for index, record in records if record and record.get("truncated_fields")]
    needed = [(index, record) for index, record in records
              if record and (record.get("truncated_fields") or record.get("type") == "GENERIC")]
    if not needed:
        return {}
    full_path = os.path.join(os.path.dirname(path), "transcript_full.jsonl")
    try:
        full_lines = _read_lines(full_path)
    except (OSError, ValueError):
        if truncated:
            session["gaps"].append({"kind": "truncated_without_full_file", "lines": truncated})
        return {}
    restored = {}
    for index, compact in needed:
        if index - 1 < len(full_lines):
            try:
                record = _as_dict(json.loads(full_lines[index - 1]))
            except ValueError:
                continue
            if (record.get("type") == compact.get("type")
                    and record.get("step_index") == compact.get("step_index")):
                restored[index] = record
    return restored


def _agy_args(value):
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except ValueError:
            return {"command": value}
        return parsed if isinstance(parsed, dict) else {}
    return value if isinstance(value, dict) else {}


def _agy_request_text(content):
    text = content if isinstance(content, str) else ""
    if not text:
        return []
    if text.startswith("<USER_REQUEST>"):
        text = text[len("<USER_REQUEST>"):]
    if "</USER_REQUEST>" in text:
        text = text.split("</USER_REQUEST>", 1)[0]
    return [text.strip()]


# --- codebuddy -----------------------------------------------------------------------------
# CodeBuddy is a flat JSONL stream: a top-level `cwd`/`sessionId`/`timestamp` on every record,
# `message` records with `role` and `content`, and separate `function_call` /
# `function_call_result` records paired by `callId`. That pairing is exact, so a result is never
# attributed to a neighboring call; output facts reuse `_output_facts` and `durationMs` is the
# tool's own reported wall time. Usage is only marked known when a verified counter was present;
# `turn-metrics.tokenDelta` has no verified semantics and stays unknown rather than summed.
CODEBUDDY_OK_STATUSES = frozenset({"completed", "complete", "success", "succeeded", "ok"})
CODEBUDDY_FAILED_STATUSES = frozenset({
    "incomplete", "failed", "failure", "error", "errored", "cancelled", "canceled", "aborted",
    "timeout",
})
CODEBUDDY_RUNNING_STATUSES = frozenset({"running", "in_progress", "pending", "queued"})


def _codebuddy_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value != value or value < 0:
        return None
    if isinstance(value, int):
        return value
    return int(value) if value.is_integer() else value


def _codebuddy_first_number(block, keys):
    for key in keys:
        value = _codebuddy_number(block.get(key))
        if value is not None:
            return value
    return None


def _codebuddy_nested_number(block, path):
    current = block
    for key in path:
        current = _as_dict(current).get(key)
    return _codebuddy_number(current)


def _codebuddy_duration_ms(record):
    for key in ("durationMs", "duration_ms"):
        value = _codebuddy_number(record.get(key))
        if value is not None:
            return int(value)
    return None


def _codebuddy_output(raw_output):
    """(texts, output_text) from a `function_call_result.output` value."""
    if isinstance(raw_output, str):
        return [raw_output], raw_output
    if isinstance(raw_output, list):
        texts = _content_texts(raw_output)
        if not texts:
            texts = [part for part in raw_output if isinstance(part, str)]
        return texts, " ".join(texts)
    block = _as_dict(raw_output)
    if isinstance(block.get("text"), str):
        return [block["text"]], block["text"]
    if "content" in block:
        texts = _content_texts(block.get("content"))
        return texts, " ".join(texts)
    return [], None


def _codebuddy_snapshot(block):
    """One token-usage snapshot with OpenAI-style names; absent fields stay None."""
    block = _as_dict(block)
    if not block:
        return None
    input_tokens = _codebuddy_first_number(
        block, ("input_tokens", "input", "prompt_tokens", "promptTokens"))
    output_tokens = _codebuddy_first_number(
        block, ("output_tokens", "output", "completion_tokens", "completionTokens"))
    cached = _codebuddy_first_number(
        block, ("cache_read_input_tokens", "cache_read_tokens", "cacheRead", "cached_input"))
    reasoning = _codebuddy_first_number(block, ("reasoning_tokens", "reasoning"))
    total = _codebuddy_first_number(block, ("total_tokens", "totalTokens", "total"))
    if total is None and input_tokens is not None and output_tokens is not None:
        total = input_tokens + output_tokens
    if all(value is None for value in (input_tokens, cached, output_tokens, reasoning, total)):
        return None
    return {"input": input_tokens, "cached_input": cached, "output": output_tokens,
            "reasoning": reasoning, "total": total}


def _codebuddy_raw_usage(record):
    """Provider `rawUsage` for one model request, using Orca's verified accounting rules."""
    raw = _as_dict(_as_dict(record.get("providerData")).get("rawUsage"))
    if not raw:
        return None
    input_tokens = _codebuddy_first_number(
        raw, ("prompt_tokens", "inputTokens", "input_tokens"))
    output_tokens = _codebuddy_first_number(
        raw, ("completion_tokens", "outputTokens", "output_tokens"))
    cached = _codebuddy_nested_number(raw, ("prompt_tokens_details", "cached_tokens"))
    for key in ("prompt_cache_hit_tokens", "cached_tokens", "cache_read_input_tokens"):
        if cached is None:
            cached = _codebuddy_number(raw.get(key))
    if cached is not None and input_tokens is not None:
        cached = min(cached, input_tokens)
    reasoning = _codebuddy_nested_number(
        raw, ("completion_tokens_details", "reasoning_tokens"))
    if reasoning is None:
        reasoning = _codebuddy_number(raw.get("completion_thinking_tokens"))
    if reasoning is not None and output_tokens is not None:
        reasoning = min(reasoning, output_tokens)
    total = _codebuddy_number(raw.get("total_tokens"))
    if total is None:
        total = _codebuddy_number(raw.get("totalTokens"))
    if total is None and input_tokens is not None and output_tokens is not None:
        total = input_tokens + output_tokens
    if all(value is None for value in (input_tokens, cached, output_tokens, reasoning, total)):
        return None
    return {"input": input_tokens, "cached_input": cached, "output": output_tokens,
            "reasoning": reasoning, "total": total}


def _codebuddy_sum_or_unknown(events, field):
    values = [event.get(field) for event in events]
    if not values or any(value is None for value in values):
        return None
    return sum(values)


def _codebuddy_usage(raw_events, message_snapshot, billing_snapshot, turn_metrics_seen):
    if raw_events:
        return {
            "known": True,
            "counter_semantics": "per_request_sum",
            "total_tokens": _codebuddy_sum_or_unknown(raw_events, "total"),
            "input": _codebuddy_sum_or_unknown(raw_events, "input"),
            "cached_input": _codebuddy_sum_or_unknown(raw_events, "cached_input"),
            "output": _codebuddy_sum_or_unknown(raw_events, "output"),
            "reasoning": _codebuddy_sum_or_unknown(raw_events, "reasoning"),
            "cost_known": None,
        }
    snapshot = message_snapshot or billing_snapshot
    if snapshot is not None:
        return {
            "known": any(value is not None for value in snapshot.values()),
            "counter_semantics": "cumulative_thread_snapshot",
            "total_tokens": snapshot.get("total"),
            "input": snapshot.get("input"),
            "cached_input": snapshot.get("cached_input"),
            "output": snapshot.get("output"),
            "reasoning": snapshot.get("reasoning"),
            "cost_known": None,
        }
    if turn_metrics_seen:
        return {
            "known": False,
            "counter_semantics": "unverified",
            "total_tokens": None,
            "input": None,
            "cached_input": None,
            "output": None,
            "reasoning": None,
            "cost_known": None,
        }
    return {
        "known": False,
        "counter_semantics": "absent",
        "total_tokens": None,
        "input": None,
        "cached_input": None,
        "output": None,
        "reasoning": None,
        "cost_known": None,
    }


def parse_codebuddy(path, issue=None):
    """CodeBuddy JSONL: flat records with top-level cwd/sessionId, calls paired by callId."""
    raw = _read_lines(path)
    session = {"agent": "codebuddy", "contract": CONTRACTS["codebuddy"], "path": path,
               "bytes": _bytes(path), "sha256": file_sha256(path), "gaps": []}
    records = []
    for index, line in enumerate(raw, 1):
        try:
            records.append((index, json.loads(line)))
        except ValueError:
            session["gaps"].append({"kind": "malformed_line", "line": index})
    if not records:
        session["gaps"].append({"kind": "empty_transcript"})
        return _finish(session)
    session.update({
        "session_id": None,
        "parent_thread_id": None,
        "thread_source": "user",
        "cwd": None,
        "workspace_roots": [],
        "first_at": None,
    })
    turns, calls, tools = [], [], {}
    user_text = []
    entry_text = ""
    first_edit = None
    current_turn = None
    last_at = None
    results = verdicts = 0
    retries = []
    unknown_records = {}
    raw_usage_events = []
    raw_usage_seen = set()
    message_usage = None
    billing_usage = None
    turn_metrics_seen = False
    for record_position, (index, record) in enumerate(records):
        if not isinstance(record, dict):
            session["gaps"].append({"kind": "malformed_record", "line": index})
            continue
        stamp = _iso(record.get("timestamp"))
        if session["first_at"] is None and stamp is not None:
            session["first_at"] = stamp
        if stamp is not None:
            last_at = stamp
        retry_event = _retry_wait_event(
            record, record.get("message"), line=index,
            default_timestamp=record.get("timestamp"))
        if retry_event is not None:
            retries.append(retry_event)
        if session["session_id"] is None and record.get("sessionId"):
            session["session_id"] = record.get("sessionId")
        if (session["cwd"] is None and isinstance(record.get("cwd"), str)
                and record["cwd"].strip()):
            session["cwd"] = record["cwd"]
        raw_usage = _codebuddy_raw_usage(record)
        if raw_usage is not None:
            provider = _as_dict(record.get("providerData"))
            identity = tuple(provider.get(key) for key in
                             ("conversationRequestId", "stepSeq", "messageId"))
            if all(part is None for part in identity):
                identity = None
            if identity is None or identity not in raw_usage_seen:
                if identity is not None:
                    raw_usage_seen.add(identity)
                raw_usage_events.append(raw_usage)
        kind = record.get("type")
        if kind not in KNOWN_CODEBUDDY_RECORDS:
            if retry_event is None:
                key = kind or "<missing>"
                unknown_records[key] = unknown_records.get(key, 0) + 1
            continue
        if kind == "message":
            raw_message = record.get("message")
            message_record = _as_dict(raw_message)
            role = record.get("role") or message_record.get("role")
            content = record.get("content")
            if content is None and isinstance(raw_message, str):
                content = raw_message
            if content is None and "content" in message_record:
                content = message_record.get("content")
            texts = _content_texts(content)
            if role == "user":
                current_turn = {"index": len(turns) + 1, "started_at": stamp,
                                "ended_at": None, "duration_s": None, "ttft_s": None,
                                "line": index}
                turns.append(current_turn)
                user_text.extend(texts)
                if not entry_text:
                    entry_text = entry_text_from_texts(texts)
            elif role == "assistant":
                if current_turn is not None:
                    current_turn["ended_at"] = stamp
                usage_block = _as_dict(message_record.get("usage"))
                if not usage_block:
                    usage_block = _as_dict(record.get("usage"))
                if usage_block:
                    snapshot = _codebuddy_snapshot(usage_block)
                    if snapshot is not None:
                        message_usage = snapshot
        elif kind == "function_call":
            argument = _json_arg(record.get("arguments"))
            canonical = classify_tool(record.get("name"), argument)
            tools[canonical] = tools.get(canonical, 0) + 1
            call = {
                "line": index, "index": len(calls) + 1, "kind": canonical,
                "name": record.get("name"), "call_id": record.get("callId"),
                "command": _command_key(argument.get("command") or argument.get("cmd")),
                "timestamp": stamp, "exit_code": None, "ok": None,
            }
            call_duration = _codebuddy_duration_ms(record)
            if call_duration is not None:
                call["tool_wall_ms"] = call_duration
            calls.append(annotate_call(call, argument))
            if canonical == "edit" and first_edit is None:
                first_edit = len(calls)
        elif kind == "function_call_result":
            results += 1
            texts, output = _codebuddy_output(record.get("output"))
            code = _exit_code(output)
            if code is not None:
                verdicts += 1
            call_id = record.get("callId")
            target = None
            if call_id:
                for entry in reversed(calls):
                    if entry.get("call_id") == call_id and entry.get("result_line") is None:
                        target = entry
                        break
            if target is not None:
                if code is not None:
                    target["exit_code"] = code
                    target["ok"] = code == 0
                status = record.get("status")
                status_key = status.strip().lower() if isinstance(status, str) else ""
                if status_key in CODEBUDDY_FAILED_STATUSES:
                    target["ok"] = False
                elif status_key in CODEBUDDY_OK_STATUSES and target.get("ok") is None:
                    target["ok"] = True
                facts = _output_facts(texts, output, failed=_call_failed(target))
                target["result_line"] = index
                target["result_at"] = stamp
                target["output_markers"] = output_markers(texts, index, target.get("ok"))
                target["output_digest"] = facts["digest"]
                target["recorded_output_bytes"] = facts["bytes"]
                target["output_truncated"] = facts["truncated"]
                duration = _codebuddy_duration_ms(record)
                wall = duration if duration is not None else facts["wall_ms"]
                if wall is None:
                    wall = target.get("tool_wall_ms")
                target["tool_wall_ms"] = wall
                target["inner_tool_wall_ms"] = facts["inner_wall_ms"]
                statuses = list(facts["statuses"])
                if status_key in CODEBUDDY_RUNNING_STATUSES:
                    statuses.append("running")
                target["outcome"] = _call_outcome(target, statuses)
                if _dispatch_check(target.get("command")):
                    _keep_dispatch_text(session, index, output)
                if rejection := _glob_rejection(
                        texts, index, target, record.get("timestamp"),
                        records[record_position + 1]
                        if record_position + 1 < len(records) else None):
                    target.setdefault("zsh_glob_rejection", rejection)
        elif kind == "turn-metrics":
            turn_metrics_seen = True
            duration = _codebuddy_duration_ms(record)
            if duration is not None and turns:
                target_turn = current_turn if current_turn is not None else turns[-1]
                target_turn["duration_s"] = round(duration / 1000.0, 3)
                if target_turn.get("ended_at") is None:
                    target_turn["ended_at"] = stamp
        elif kind == "credit-usage":
            billing = _as_dict(_as_dict(record.get("providerData")).get("billingUsage"))
            if billing:
                snapshot = _codebuddy_snapshot(billing)
                if snapshot is not None:
                    billing_usage = snapshot
    if session["cwd"]:
        session["workspace_roots"] = [session["cwd"]]
    else:
        session["gaps"].append({"kind": "missing_workspace_binding"})
    for turn in turns:
        if turn["duration_s"] is None:
            turn["duration_s"] = _seconds(turn["ended_at"], turn["started_at"])
    for record_type, count in sorted(unknown_records.items()):
        session["gaps"].append({"kind": "unknown_record_type", "record_type": record_type,
                                "count": count})
    session.update({
        "turns": turns, "tool_calls": calls, "tool_calls_by_kind": _sorted_counts(tools),
        "first_edit_call": first_edit,
        "calls_before_first_edit": (first_edit - 1) if first_edit else None,
        "exit_code_coverage": {"results": results, "with_verdict": verdicts},
        "usage": _codebuddy_usage(raw_usage_events, message_usage, billing_usage,
                                  turn_metrics_seen),
        "user_text": " ".join(user_text),
        "entry_text": entry_text,
        "last_at": last_at,
        "provider_retry_waits": retries,
    })
    return _finish(session, issue=issue)
